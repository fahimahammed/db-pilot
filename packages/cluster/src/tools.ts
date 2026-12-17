import { setTimeout as sleep } from 'node:timers/promises';
import { ConnectionLostError, type Step } from '@dbpilot/core';
import { BackupStore, type ClusterRecord, ClusterStore, type Database, type KeyRing, type NodeRecord, ServerStore } from '@dbpilot/store';
import { Cloudflare } from './dns.ts';
import { describeSet, type SetConfig, type SetMember, type SetStatus } from './members.ts';
import { isMongoError, LoginRefusedError, type Mongo, type MongoLogin } from './mongo.ts';
import { argsHash, type DatabaseNode } from './node.ts';

export const MINUTE = 60_000;
/** Longer than the 14 minutes that the helper gives each apt command. */
export const INSTALL_MS = 45 * MINUTE;
export const PRIMARY_WAIT_MS = 60_000;
export const ROLLBACK_MS = 75_000;
export const ADMIN = 'dbpilot-admin';
export const MONITOR = 'dbpilot-monitor';
export const IMPORTER = 'dbpilot-import';
export const BACKUP = 'dbpilot-backup';
/** Names that people cannot use for their own users. */
export const isReservedUser = (name: string): boolean => name.startsWith('dbpilot-') || name === '__system';

export const MONITOR_ROLES = [{ role: 'clusterMonitor', db: 'admin' }, { role: 'read', db: 'local' }];

export interface Accounts {
  admin: string;
  monitor: string;
  /** Only after backups were set up, or on a restored database until the restore is finished. */
  backup?: string;
}
export const secretContext = {
  accounts: (clusterId: string) => `cluster:${clusterId}:accounts`,
  caKey: (clusterId: string) => `cluster:${clusterId}:ca`,
  nodeKey: (nodeId: string) => `node:${nodeId}:tls`,
  operation: (id: string) => `operation:${id}`,
  dns: 'dns:token',
  mail: 'mail:password',
  heartbeat: 'heartbeat:url',
  storage: (ownerId: string) => `storage:${ownerId}`,
};

export interface StepContext {
  db: Database;
  keys: KeyRing;
  now: () => number;
  fetch: typeof fetch;
  importsDir: string;
  wait?: (ms: number) => Promise<unknown>;
  operationId: string;
  cluster: ClusterRecord;
  /** The same connection for the same server during one operation. */
  open: (record: NodeRecord) => DatabaseNode;
  params: Record<string, unknown>;
  secret: string | null;
  /** Everything here is hidden in errors. Steps can add to it. */
  secrets: string[];
}

export type Plan = (c: Tools) => Step[];
export type Answer = 'done' | 'not_done' | 'unsure';

/** One server of the database. */
export class Target {
  readonly id: string;
  readonly #t: Tools;
  constructor(t: Tools, id: string) {
    this.id = id;
    this.#t = t;
  }
  get record(): NodeRecord {
    return this.#t.clusters.member(this.id);
  }
  get node(): DatabaseNode {
    return this.#t.c.open(this.record);
  }
  get serverName(): string {
    return new ServerStore(this.#t.c.db).get(this.record.serverId).name;
  }
  /** Its id in the replica set. */
  get setId(): number {
    return this.record.number - 1;
  }
  /** What the replica set calls it. */
  get host(): string {
    const { hostname, address } = this.record;
    return `${hostname ?? address}:27017`;
  }
  async helper(op: string, args: object = {}, timeoutMs?: number): Promise<void> {
    await this.node.installHelper();
    await this.node.helper(this.#t.c.operationId, op, args, timeoutMs === undefined ? {} : { timeoutMs });
  }
}

/** The primary changed while a command was on its way, so nobody knows whether it was done. */
const CHANGED_PRIMARY = [
  'NotWritablePrimary', 'NotPrimaryNoSecondaryOk', 'NotPrimaryOrSecondary', 'PrimarySteppedDown', 'InterruptedDueToReplStateChange',
  'ShutdownInProgress', 'InterruptedAtShutdown',
];

/** What the steps share. Desired state is read again for each step, never remembered. */
export class Tools {
  readonly c: StepContext;
  readonly clusters: ClusterStore;
  readonly backups: BackupStore;
  readonly wait: (ms: number) => Promise<unknown>;
  readonly #targets = new Map<string, Target>();
  #lastPrimary: Target | undefined;

  constructor(c: StepContext) {
    this.c = c;
    this.clusters = new ClusterStore(c.db);
    this.backups = new BackupStore(c.db);
    this.wait = c.wait ?? ((ms) => sleep(ms));
    if (c.secret) c.secrets.push(c.secret);
    c.secrets.push(...Object.values(this.accounts()));
  }

  get cluster(): ClusterRecord {
    return this.clusters.get(this.c.cluster.id);
  }
  target(id: string): Target {
    const known = this.#targets.get(id) ?? new Target(this, id);
    this.#targets.set(id, known);
    return known;
  }
  /** Every server of the database that can still take part. Without one that a person called gone. */
  get targets(): Target[] {
    const { leaving, gone, survivor } = this.c.params;
    return this.clusters.members(this.c.cluster.id)
      .filter((n) => (typeof survivor === 'string' ? n.id === survivor : !(gone === true && n.id === leaving)))
      .map((n) => this.target(n.id));
  }
  get joining(): Target[] {
    return this.targets.filter((n) => n.record.state === 'joining');
  }
  /** For work on a database that can only have one server yet. */
  get first(): Target {
    const [first] = this.targets;
    if (!first) throw new Error('This database has no server');
    return first;
  }
  text(name: string): string {
    const value = this.c.params[name];
    if (typeof value !== 'string') throw new Error(`The operation has no ${name}`);
    return value;
  }
  accounts(): Accounts {
    const { id, accountsSealed } = this.c.cluster;
    return JSON.parse(this.c.keys.unseal(accountsSealed, secretContext.accounts(id))) as Accounts;
  }
  on<T>(n: Target, login: MongoLogin | null, work: (m: Mongo) => Promise<T>): Promise<T> {
    return n.node.mongo(this.cluster.caCertificate, login, work);
  }
  /** Looks for it each time, because MongoDB can choose another one at any moment. */
  async primary(): Promise<Target> {
    const { targets } = this;
    if (targets.length === 1) return this.first;
    const ask = (n: Target) => this.on(n, null, async (m) => {
      const hello = await m.command('admin', { hello: 1 });
      return { n, isPrimary: hello['setName'] === this.cluster.name && hello['isWritablePrimary'] === true, election: String(hello['electionId'] ?? '') };
    });
    const last = this.#lastPrimary;
    if (last && targets.includes(last) && (await ask(last).catch(() => undefined))?.isPrimary) return last;
    const answers = await Promise.allSettled(targets.map(ask));
    // For some seconds, an old primary that was cut off still believes that it is one.
    const [newest] = answers.flatMap((a) => (a.status === 'fulfilled' && a.value.isPrimary ? [a.value] : []))
      .sort((a, b) => b.election.localeCompare(a.election));
    if (newest) return (this.#lastPrimary = newest.n);
    const broken = answers.find((a) => a.status === 'rejected' && !(a.reason instanceof ConnectionLostError));
    if (broken?.status === 'rejected') throw broken.reason;
    const away = targets.filter((_, i) => answers[i]?.status === 'rejected').map((n) => n.serverName);
    throw new ConnectionLostError(`The database has no primary at this moment${away.length > 0 ? `. No answer from ${away.join(' and ')}` : ''}`);
  }
  /** Works on the primary. */
  async as<T>(login: MongoLogin | null, work: (m: Mongo) => Promise<T>): Promise<T> {
    try {
      return await this.on(await this.primary(), login, work);
    } catch (error) {
      if (isMongoError(error, ...CHANGED_PRIMARY)) throw new ConnectionLostError('The primary changed at this moment', { cause: error });
      throw error;
    }
  }
  get admin(): MongoLogin {
    return { username: ADMIN, password: this.accounts().admin };
  }
  asAdmin<T>(work: (m: Mongo) => Promise<T>): Promise<T> {
    return this.as(this.admin, work);
  }
  /** The members as the primary sees them. */
  readSet(): Promise<SetMember[]> {
    return this.asAdmin(async (m) => describeSet(await readConfig(m), await readStatus(m)));
  }
  canLogIn(username: string, password: string): Promise<boolean> {
    return this.as({ username, password }, async (m) => {
      await m.command('admin', { ping: 1 });
      return true;
    }).catch((error: unknown) => {
      if (error instanceof LoginRefusedError) return false;
      throw error;
    });
  }
  /** What the helper wrote down about this operation, on whichever server it ran. */
  async receipt(op: string): Promise<{ result?: string } | undefined> {
    const answers = await Promise.allSettled(this.targets.map(async (n) => (await n.node.status()).receipts[op]));
    const found = answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : [])).find((r) => r?.operationId === this.c.operationId);
    const failed = answers.find((a) => a.status === 'rejected');
    if (!found && failed?.status === 'rejected') throw failed.reason;
    return found;
  }
  cloudflare(): { api: Cloudflare; zone: string; zoneId: string } {
    const settings = this.clusters.dns();
    if (!settings) throw new Error('Cloudflare is not set up any more');
    const token = this.c.keys.unseal(settings.tokenSealed, secretContext.dns);
    this.c.secrets.push(token);
    return { api: new Cloudflare(token, this.c.fetch), zone: settings.zone, zoneId: settings.zoneId };
  }
  get mark(): string {
    return `dbpilot:${this.c.cluster.id}`;
  }
}

/** Work that only this program has to remember. It is done as soon as `run` returns. */
export function local(key: string, run: () => void | Promise<void>): Step {
  let finished = false;
  return {
    key,
    run: async () => {
      await run();
      finished = true;
    },
    check: async () => (finished ? 'done' : 'not_done'),
  };
}

/** For operations of the helper whose receipt is the whole answer. */
export const helperStep = (n: Target, key: string, op: string, args: object, timeoutMs: number): Step => ({
  key,
  run: () => n.helper(op, args, timeoutMs),
  check: async () => ((await n.node.status()).receipts[op]?.argsSha256 === argsHash(args) ? 'done' : 'not_done'),
});

/**
 * The same step on several servers. One that is away does not stop the others, so an address rule
 * still reaches every server that works. "Away" wins over "failed", because that work may go on.
 */
export function each(
  t: Tools, key: string, pick: () => Target[], make: (n: Target) => Step, { oneByOne = false }: { oneByOne?: boolean } = {},
): Step {
  const made = new Map<string, Step>();
  const stepFor = (n: Target): Step => {
    const step = made.get(n.id) ?? make(n);
    made.set(n.id, step);
    return step;
  };
  const all = async <T>(work: (step: Step) => Promise<T>): Promise<T[]> => {
    const targets = pick();
    if (targets.length === 1 && targets[0] && t.targets.length === 1) return [await work(stepFor(targets[0]))];
    const results: T[] = [];
    const problems: { lost: boolean; text: string; cause: unknown }[] = [];
    const one = async (n: Target): Promise<void> => {
      try {
        results.push(await work(stepFor(n)));
      } catch (cause) {
        problems.push({ lost: cause instanceof ConnectionLostError, text: `${n.serverName}: ${cause instanceof Error ? cause.message : String(cause)}`, cause });
      }
    };
    if (oneByOne) {
      for (const n of targets) if (problems.length === 0) await one(n);
    } else {
      await Promise.all(targets.map(one));
    }
    if (problems.length === 0) return results;
    const text = problems.map((p) => p.text).join('. ');
    const lost = problems.find((p) => p.lost);
    throw lost ? new ConnectionLostError(text, { cause: lost.cause }) : new Error(text, { cause: problems[0]?.cause });
  };
  return {
    key,
    run: async () => {
      const several = t.targets.length > 1;
      await all(async (step) => {
        if (several && (await step.check()) === 'done') return;
        await step.run();
      });
    },
    check: async () => {
      const answers = await all((step) => step.check());
      return answers.includes('unsure') ? 'unsure' : answers.includes('not_done') ? 'not_done' : 'done';
    },
  };
}

export const readConfig = async (m: Mongo): Promise<SetConfig> =>
  (await m.command('admin', { replSetGetConfig: 1 }))['config'] as SetConfig;
export const readStatus = async (m: Mongo): Promise<SetStatus> =>
  (await m.command('admin', { replSetGetStatus: 1 })) as unknown as SetStatus;

export async function isPrimary(m: Mongo, name: string): Promise<boolean> {
  const hello = await m.command('admin', { hello: 1 });
  if (hello['setName'] !== undefined && hello['setName'] !== name) {
    throw new Error('This MongoDB belongs to another replica set');
  }
  return hello['setName'] === name && hello['isWritablePrimary'] === true;
}

export async function waitForPrimary(t: Tools, m: Mongo): Promise<void> {
  for (let waited = 0; !(await isPrimary(m, t.cluster.name)); waited += 1000) {
    if (waited >= PRIMARY_WAIT_MS) throw new Error('The replica set has no primary after 60 seconds');
    await t.wait(1000);
  }
}

export async function saveUser(m: Mongo, username: string, password: string, roles: { role: string; db: string }[]) {
  const { users } = (await m.command('admin', { usersInfo: username })) as unknown as { users: unknown[] };
  const command = users.length > 0 ? { updateUser: username } : { createUser: username };
  await m.command('admin', { ...command, pwd: password, roles, writeConcern: { w: 'majority' } });
}

export const hasCollections = async (m: Mongo, database: string): Promise<boolean> => {
  const found = await m.command(database, { listCollections: 1, nameOnly: true });
  return (found['cursor'] as { firstBatch: unknown[] }).firstBatch.length > 0;
};

export const userExists = async (m: Mongo, username: string): Promise<boolean> =>
  ((await m.command('admin', { usersInfo: username }))['users'] as unknown[]).length > 0;
