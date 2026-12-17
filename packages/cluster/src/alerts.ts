import { redact, safeText } from '@dbpilot/core';
import { AlertStore, type Database, type KeyRing, type Seen, type Unsent } from '@dbpilot/store';
import type { Message, SendMail } from './mail.ts';
import type { Availability, MemberHealth } from './members.ts';
import { secretContext } from './tools.ts';

export type { Message } from './mail.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LAG_SECONDS = 30;
const DISK_PERCENT = 80;
const CERTIFICATE_DAYS = 14;
/** Elections that are older are history, for example after a restart of dbpilot. */
const ELECTION_NEWS = 60 * MINUTE;

/** What the alerter needs to know about one database. */
export interface ClusterView {
  id: string;
  name: string;
  level: Availability['level'];
  problem: string | null;
  members: (Pick<MemberHealth, 'name' | 'state' | 'lagSeconds' | 'problem'> & {
    nodeId: string; isJoining: boolean; diskUsedPercent: number | null;
  })[];
  backupProblems: string[];
  certificateExpiresAt: number;
  /** The newest operation, when it waits for a person. */
  operation: { id: string; type: string; status: string; error: string | null } | null;
  election: { term: number; primary: string; at: number } | null;
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** These are news at once. The others must be seen twice, so an election of some seconds sends nothing. */
const isUrgent = (s: Seen): boolean => s.kind === 'event' || s.key.endsWith(':stopped') || s.key.includes(':operation:');

export function problemsOf(c: ClusterView, now: number): Seen[] {
  const found: Seen[] = [];
  const add = (key: string, text: string, kind: Seen['kind'] = 'problem') =>
    found.push({ key: `${c.id}:${key}`, clusterId: c.id, kind, text: `${c.name}: ${text}` });
  if (c.level === 'stopped') add('stopped', c.problem ?? 'The database refuses writes.');
  for (const m of c.members) {
    if (m.isJoining) continue;
    if (m.state === 'away') add(`${m.nodeId}:away`, `${m.name} does not answer.${m.problem ? ` ${m.problem}` : ''}`);
    if (m.state === 'secondary' && m.lagSeconds !== null && m.lagSeconds > LAG_SECONDS) {
      add(`${m.nodeId}:lag`, `${m.name} is ${Math.round(m.lagSeconds)} seconds behind the primary.`);
    }
  }
  for (const m of c.members) {
    if (m.diskUsedPercent !== null && m.diskUsedPercent >= DISK_PERCENT) add(`${m.nodeId}:disk`, `the disk of ${m.name} is ${Math.round(m.diskUsedPercent)}% full.`);
  }
  if (c.backupProblems.length > 0) add('backup', c.backupProblems.join(' '));
  if (c.certificateExpiresAt - now < CERTIFICATE_DAYS * DAY) {
    add('certificate', `the certificate ends on ${utc(c.certificateExpiresAt)}. dbpilot renews it 30 days earlier, so the renewal did not work.`);
  }
  if (c.operation && ['failed', 'needs_operator'].includes(c.operation.status)) {
    const what = c.operation.status === 'failed' ? 'failed' : 'needs a person';
    add(`operation:${c.operation.id}`, `the operation ${c.operation.type} ${what}.${c.operation.error ? ` ${c.operation.error}` : ''}`);
  }
  if (c.election && now - c.election.at < ELECTION_NEWS) add(`primary:${c.election.term}`, `${c.election.primary} became primary at ${utc(c.election.at)}.`, 'event');
  return found;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function compose(changes: readonly Unsent[]): Message {
  const groups: [string, Unsent['change'][], (u: Unsent) => string][] = [
    ['New problems', ['opened'], (u) => ` (since ${utc(u.openedAt)})`],
    ['Still open', ['reminder'], (u) => ` (since ${utc(u.openedAt)})`],
    ['Happened', ['happened'], () => ''],
    ['Was a problem, solved now', ['opened and solved'], (u) => ` (from ${utc(u.openedAt)} to ${utc(u.closedAt ?? u.openedAt)})`],
    ['Solved', ['solved'], (u) => ` (at ${utc(u.closedAt ?? u.openedAt)})`],
  ];
  const parts = groups.flatMap(([title, kinds, when]) => {
    const list = changes.filter((c) => kinds.includes(c.change));
    return list.length === 0 ? [] : [`${title}:\n${list.map((u) => `- ${u.text}${when(u)}`).join('\n')}`];
  });
  const n = (kinds: Unsent['change'][]) => changes.filter((c) => kinds.includes(c.change)).length;
  const summary = [
    n(['opened']) > 0 && count(n(['opened']), 'new problem'),
    n(['reminder']) > 0 && `${n(['reminder'])} still open`,
    n(['solved', 'opened and solved']) > 0 && `${n(['solved', 'opened and solved'])} solved`,
    n(['happened']) > 0 && count(n(['happened']), 'event'),
  ].filter(Boolean).join(', ');
  return {
    subject: `dbpilot: ${summary}`,
    text: `${parts.join('\n\n')}\n\nThe console shows every server and operation. Times are in UTC.\n`,
  };
}

interface AlerterDeps {
  db: Database;
  keys: KeyRing;
}

/** Keeps problems as open or solved, and sends one email for each round that changed something. */
export class Alerter {
  readonly #store: AlertStore;
  readonly #keys: KeyRing;
  readonly #send: SendMail;
  /** Seen in the round before, but maybe not yet news. */
  #previous = new Set<string>();

  constructor(deps: AlerterDeps, send: SendMail) {
    this.#store = new AlertStore(deps.db);
    this.#keys = deps.keys;
    this.#send = send;
  }

  async round(clusters: readonly ClusterView[], now: number): Promise<void> {
    const seen = clusters.flatMap((c) => problemsOf(c, now));
    const open = new Set(this.#store.list({ open: true, limit: 10_000 }).map((a) => a.key));
    const news = seen.filter((s) => isUrgent(s) || this.#previous.has(s.key) || open.has(s.key));
    this.#previous = new Set(seen.map((s) => s.key));
    this.#store.sync(now, news);
    await this.send(now);
  }

  /** Also after an event that was saved outside of a round. A failure stays for the next round. */
  async send(now: number): Promise<void> {
    const settings = this.#settings();
    if (!settings) return;
    const unsent = this.#store.unsent(now, DAY);
    if (unsent.length === 0) return;
    try {
      await this.#send(settings, compose(unsent));
      this.#store.markSent(unsent, now);
    } catch (error) {
      this.#store.setMailError(this.#explain(error, settings.password));
    }
  }

  async test(): Promise<void> {
    const settings = this.#settings();
    if (!settings) throw new Error('Save the mail settings first');
    try {
      await this.#send(settings, {
        subject: 'dbpilot: test message',
        text: 'This is a test from dbpilot. Alerts about your databases will come the same way.\n',
      });
    } catch (error) {
      throw new Error(this.#explain(error, settings.password));
    }
  }

  #settings() {
    const settings = this.#store.mail();
    return settings && {
      ...settings,
      password: settings.passwordSealed && this.#keys.unseal(settings.passwordSealed, secretContext.mail),
    };
  }

  #explain(error: unknown, password: string | null): string {
    return safeText(redact(error instanceof Error ? error.message : String(error), password === null ? [] : [password]));
  }
}
