import { redact, safeText } from '@dbpilot/core';
import { AlertStore, AuditStore, BackupStore, type ClusterRecord, ClusterStore, type NodeRecord, ServerStore } from '@dbpilot/store';
import { BackupKeeper } from './backup-keeper.ts';
import { ControllerBackup } from './controller-backup.ts';
import { Cloudflare, namesOf } from './dns.ts';
import { Alerter, type ClusterView } from './alerts.ts';
import { Heartbeat } from './heartbeat.ts';
import { sendMail } from './mail.ts';
import { decide } from './maintenance.ts';
import { updateFor } from './versions.ts';
import { type Availability, availability, describeSet, type MemberHealth, nameOfNumber, type SetMember } from './members.ts';
import { type Metrics, type Sample, takeSample } from './metrics.ts';
import type { Mongo } from './mongo.ts';
import { DatabaseNode } from './node.ts';
import { type Accounts, MONITOR, secretContext } from './tools.ts';
import { type ClusterDeps, planOperation, type Worker } from './worker.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RENEW_BEFORE_MS = 30 * DAY;
const RENEW_RETRY_MS = DAY;
export const MAX_DOMAIN_ADDRESSES = 50;
const ACTOR = 'dbpilot';

/** An operation of these kinds restarts nothing, and can take hours. */
const CALM = ['backup', 'grow', 'replace-member'];

export interface ClusterMember extends MemberHealth {
  nodeId: string;
}
export interface Health {
  /** Of the primary, or of the first server while there is none. */
  metrics: Metrics | null;
  level: Availability['level'];
  /** What a person should know. `metrics` can then be from an earlier look. */
  problem: string | null;
  members: ClusterMember[];
}
const NOTHING: Health = { metrics: null, level: 'unknown', problem: null, members: [] };

/** IPv4 addresses as sorted networks, or an error when there is nothing usable. */
export async function resolveDomain(deps: Pick<ClusterDeps, 'resolve'>, domain: string): Promise<string[]> {
  const found = [...new Set(await deps.resolve(domain))].map((ip) => `${ip}/32`).sort();
  if (found.length === 0) throw new Error(`${domain} has no IPv4 address`);
  if (found.length > MAX_DOMAIN_ADDRESSES) throw new Error(`${domain} has more than ${MAX_DOMAIN_ADDRESSES} addresses`);
  return found;
}

interface Look {
  record: NodeRecord;
  sample: Sample | null;
  problem: string | null;
}

/** For some seconds, an old primary that was cut off still believes that it is one. The higher term is right. */
function newestPrimary(looks: readonly Look[]): Look | undefined {
  return looks.filter((l) => l.sample?.metrics.role === 'primary')
    .sort((a, b) => Number(b.sample?.set.status.term) - Number(a.sample?.set.status.term))[0];
}

/** The members as the primary sees them. Without one, as any server that answers sees them. */
function viewOf(looks: readonly Look[]): SetMember[] | undefined {
  const sample = (newestPrimary(looks) ?? looks.find((l) => l.sample !== null))?.sample;
  return sample ? describeSet(sample.set.config, sample.set.status) : undefined;
}

/** A restored database shows with this document which minute it really has. MongoDB's own clock counts. */
const writeClock = (m: Mongo) =>
  m.command('dbpilot', { update: 'markers', updates: [{ q: { _id: 'clock' }, u: { $currentDate: { at: true } }, upsert: true }] });

/** Regular work: reads how clusters are, follows domains in access rules, and renews certificates. */
export class Monitor {
  readonly #deps: ClusterDeps;
  readonly #worker: Worker;
  readonly backups: BackupKeeper;
  readonly controllerBackup: ControllerBackup;
  readonly alerts: Alerter;
  readonly heartbeat: Heartbeat;
  /** When the last round of measurements ended. */
  #roundAt = 0;
  readonly #clusters: ClusterStore;
  /** By the id of the server in the database. */
  readonly #samples = new Map<string, Sample>();
  readonly #health = new Map<string, Health>();
  /** Where the DNS record of the primary points to, as far as this program knows. */
  readonly #pointed = new Map<string, string>();
  readonly #renewTriedAt = new Map<string, number>();
  readonly #open = new Set<DatabaseNode>();
  readonly #working = new Set<Promise<void>>();
  #timers: NodeJS.Timeout[] = [];
  #stopped = false;

  constructor(deps: ClusterDeps, worker: Worker) {
    this.#deps = deps;
    this.#worker = worker;
    this.#clusters = new ClusterStore(deps.db);
    this.controllerBackup = new ControllerBackup(deps);
    this.alerts = new Alerter(deps, deps.sendMail ?? sendMail);
    this.heartbeat = new Heartbeat(deps);
    this.backups = new BackupKeeper(
      deps,
      (id) => this.health(id).members.some((m) => m.state === 'primary' && m.problem === null),
      (cluster) => this.#plan(cluster, 'backup', () => ({ label: '', keep: false })),
    );
  }

  start(): void {
    this.#every(MINUTE, async () => {
      await this.measureAll();
      if (!this.#stopped) await this.alertRound();
    });
    this.#every(MINUTE, async () => void (await this.heartbeat.beat(this.#deps.now() - this.#roundAt < 2 * MINUTE, this.#deps.now())));
    this.#every(5 * MINUTE, () => this.followDomains());
    this.#every(60 * MINUTE, async () => this.renewCertificates());
    this.#every(MINUTE, async () => {
      await this.backups.lookAll();
      if (!this.#stopped) this.backups.planDue();
    });
    this.#every(60 * MINUTE, () => this.backups.expireAll());
    this.#every(MINUTE, async () => this.maintain());
    const save = async (): Promise<void> => void (await this.controllerBackup.run());
    this.#every(60 * MINUTE, save);
    this.#worker.onFinished = () => {
      const done = save().finally(() => this.#working.delete(done));
      this.#working.add(done);
    };
  }

  #every(ms: number, work: () => Promise<void>): void {
    let busy = false;
    const round = (): void => {
      if (busy || this.#stopped) return;
      busy = true;
      const done = work()
        .catch((error: unknown) => this.#deps.log('Regular work failed', error))
        .finally(() => {
          busy = false;
          this.#working.delete(done);
        });
      this.#working.add(done);
    };
    this.#timers.push(setInterval(round, ms));
    round();
  }

  health(clusterId: string): Health {
    return this.#health.get(clusterId) ?? NOTHING;
  }

  async measureAll(): Promise<void> {
    await Promise.all(this.#clusters.list().filter((c) => c.status === 'ready').map((c) => this.#measure(c)));
    this.#roundAt = this.#deps.now();
  }

  /** FR-42. Uses what the last round measured. */
  async alertRound(): Promise<void> {
    const now = this.#deps.now();
    const views = this.#clusters.list().filter((c) => c.status === 'ready').map((cluster): ClusterView => {
      const { level, problem, members } = this.health(cluster.id);
      const records = this.#clusters.members(cluster.id);
      const latest = this.#worker.latest(cluster.id);
      // The first election of a database is its start, not a failover.
      const [election, before] = this.#clusters.elections(cluster.id, 2);
      return {
        id: cluster.id, name: cluster.name, level, problem,
        members: members.map((m) => ({
          ...m, isJoining: records.find((r) => r.id === m.nodeId)?.state === 'joining', diskUsedPercent: m.metrics?.diskUsedPercent ?? null,
        })),
        // Shown in the console. Repeating it every day would teach people to ignore the emails.
        backupProblems: (this.backups.view(cluster.id)?.problems ?? []).filter((p) => !p.includes('Object Lock')),
        certificateExpiresAt: Math.min(...records.map((r) => r.certificateExpiresAt)),
        operation: latest ? { id: latest.id, type: latest.type, status: latest.status, error: latest.error } : null,
        election: election && before ? { term: election.term, primary: election.primary, at: election.at } : null,
      };
    });
    await this.alerts.round(views, now);
  }

  async #measure(cluster: ClusterRecord): Promise<void> {
    // An operation can restart MongoDB or the firewall. That is not a problem to report. One that waits
    // for a server changes nothing, and then it is most important to see how the others are.
    const busy = this.#worker.unfinished(cluster.id);
    if (this.#stopped || (busy && ['planned', 'running'].includes(busy.status) && !CALM.includes(busy.type))) return;
    const accounts = JSON.parse(
      this.#deps.keys.unseal(cluster.accountsSealed, secretContext.accounts(cluster.id)),
    ) as Accounts;
    const login = { username: MONITOR, password: accounts.monitor };
    const servers = new ServerStore(this.#deps.db);
    const nodes = this.#clusters.members(cluster.id);
    const looks = await Promise.all(nodes.map(async (record) => {
      const node = new DatabaseNode(servers.get(record.serverId), this.#deps);
      this.#open.add(node);
      try {
        const sample = await takeSample(node, cluster.caCertificate, login, this.#samples.get(record.id), this.#deps.now);
        this.#samples.set(record.id, sample);
        if (sample.metrics.role === 'primary' && new BackupStore(this.#deps.db).settings(cluster.id)?.state === 'ready') {
          await node.mongo(cluster.caCertificate, login, writeClock);
        }
        return { record, sample, problem: null };
      } catch (error) {
        return { record, sample: null, problem: safeText(error instanceof Error ? error.message : String(error)) };
      } finally {
        this.#open.delete(node);
        node.close();
      }
    }));
    if (this.#stopped) return;
    const health = this.#compose(looks);
    this.#health.set(cluster.id, health);
    this.#saveElection(cluster, looks);
    const dnsProblem = await this.#pointToPrimary(cluster, health);
    if (dnsProblem !== null) this.#health.set(cluster.id, { ...health, problem: health.problem ?? dnsProblem });
  }

  #compose(looks: readonly Look[]): Health {
    const view = viewOf(looks);
    const members = looks.map(({ record, problem }): ClusterMember => {
      const id = record.number - 1;
      const seen: SetMember = view?.find((m) => m.id === id) ??
        { id, name: nameOfNumber(record.number), host: '', votes: false, state: 'unknown', lagSeconds: null };
      const sample = this.#samples.get(record.id);
      const written = sample?.set.status.members.find((m) => m.self)?.optimeDate;
      // A server that only now becomes a member is not a problem of the database.
      const isNew = record.state === 'joining' && seen.state === 'unknown';
      return {
        ...seen, nodeId: record.id, problem: isNew ? null : problem, lastWriteAt: written instanceof Date ? written.getTime() : null,
        metrics: sample ? { ...sample.metrics, replicationLagSeconds: seen.state === 'primary' ? null : seen.lagSeconds } : null,
      };
    });
    const isJoining = (m: ClusterMember) => looks.some((l) => l.record.id === m.nodeId && l.record.state === 'joining');
    const { level, problem } = availability(members.filter((m) => !isJoining(m)));
    const main = members.find((m) => m.state === 'primary') ?? members[0];
    return { metrics: main?.metrics ?? null, level, problem, members };
  }

  /** MongoDB remembers when it chose the primary, so this also finds a failover that nobody watched. */
  #saveElection(cluster: ClusterRecord, looks: readonly Look[]): void {
    const status = newestPrimary(looks)?.sample?.set.status;
    const primary = status?.members.find((m) => m.state === 1);
    if (!status || !primary || status.members.length < 2) return;
    const now = this.#deps.now();
    this.#clusters.saveElection({
      clusterId: cluster.id, term: Number(status.term), primary: nameOfNumber(primary._id + 1),
      at: primary.electionDate?.getTime() ?? now, seenAt: now,
    });
  }

  /** For tools that can use only one address. Not an operation: an outage of Cloudflare must not block repairs. */
  async #pointToPrimary(cluster: ClusterRecord, health: Health): Promise<string | null> {
    const primary = health.members.find((m) => m.state === 'primary');
    const settings = this.#clusters.dns();
    if (!primary || cluster.zone === null || settings?.zone !== cluster.zone || this.#worker.isBusy(cluster.id)) return null;
    const { publicAddress } = this.#clusters.member(primary.nodeId);
    if (this.#pointed.get(cluster.id) === publicAddress) return null;
    const token = this.#deps.keys.unseal(settings.tokenSealed, secretContext.dns);
    try {
      await new Cloudflare(token, this.#deps.fetch)
        .pointTo(settings.zoneId, namesOf(cluster.name, cluster.zone).primary, publicAddress, `dbpilot:${cluster.id}`);
      this.#pointed.set(cluster.id, publicAddress);
      return null;
    } catch (error) {
      const why = safeText(redact(error instanceof Error ? error.message : String(error), [token]));
      return `The DNS record of the primary still points to the old server: ${why}`;
    }
  }

  /** A domain that gives no answer keeps its last good addresses. */
  async followDomains(): Promise<void> {
    for (const cluster of this.#clusters.list()) {
      if (cluster.status !== 'ready') continue;
      const changed: { id: string; addresses: string[] }[] = [];
      for (const rule of this.#clusters.rules(cluster.id)) {
        if (rule.resolvedAt === null || rule.state === 'deleting') continue;
        try {
          const addresses = await resolveDomain(this.#deps, rule.value);
          if (addresses.join() !== rule.resolved.join()) changed.push({ id: rule.id, addresses });
        } catch (error) {
          this.#deps.log(`${rule.value} gave no usable address, so its last addresses stay allowed`, error);
        }
      }
      if (changed.length === 0 || this.#stopped) continue;
      this.#plan(cluster, 'access', () => {
        const at = new Date(this.#deps.now()).toISOString();
        for (const { id, addresses } of changed) this.#clusters.setResolved(id, addresses, at);
        return {};
      });
    }
  }

  /** Starts tested patch updates in each database's window, or says why not. */
  maintain(): void {
    const now = this.#deps.now();
    const alerts = new AlertStore(this.#deps.db);
    for (const cluster of this.#clusters.list()) {
      const maintenance = this.#clusters.maintenance(cluster.id);
      if (cluster.status !== 'ready' || !maintenance) continue;
      const { level, members } = this.health(cluster.id);
      const secondaries = members.filter((m) => m.state !== 'primary');
      const lags = secondaries.map((m) => m.lagSeconds);
      const backups = new BackupStore(this.#deps.db).settings(cluster.id);
      const done = this.backups.view(cluster.id)?.backups.filter((b) => b.status === 'done') ?? [];
      const decision = decide({
        maintenance, now, version: cluster.version, available: updateFor(cluster.version), busy: this.#worker.isBusy(cluster.id),
        servers: members.length, level, maxLagSeconds: lags.includes(null) ? null : Math.max(0, ...(lags as number[])),
        backupsOn: backups?.state === 'ready', lastBackupAt: done.length === 0 ? null : Math.max(...done.map((b) => b.startedAt)) * 1000,
      });
      if (decision.kind === 'wait') continue;
      this.#clusters.markMaintenanceRun(cluster.id, now);
      if (decision.kind === 'skip') {
        alerts.event(now, { key: `${cluster.id}:update-skipped:${now}`, clusterId: cluster.id, text: `${cluster.name}: ${decision.reason}` });
      }
      if (decision.kind === 'update') this.#plan(cluster, 'update', () => ({ version: decision.version }));
    }
  }

  renewCertificates(): void {
    const now = this.#deps.now();
    for (const cluster of this.#clusters.list()) {
      if (cluster.status !== 'ready') continue;
      const nodes = this.#clusters.members(cluster.id);
      if (Math.min(...nodes.map((n) => n.certificateExpiresAt)) - now > RENEW_BEFORE_MS) continue;
      if (now - (this.#renewTriedAt.get(cluster.id) ?? 0) < RENEW_RETRY_MS) continue;
      const planned = this.#plan(cluster, 'certificate', () => ({ previousCertificates: nodes.map((n) => n.certificate) }));
      if (planned) this.#renewTriedAt.set(cluster.id, now);
    }
  }

  /** Does nothing while the cluster is busy. The next round tries again. */
  #plan(cluster: ClusterRecord, type: 'access' | 'certificate' | 'backup' | 'update', prepare: () => Record<string, unknown>): boolean {
    const planned = this.#deps.db
      .transaction(() => {
        if (this.#worker.isBusy(cluster.id)) return false;
        planOperation(this.#deps, cluster.id, type, ACTOR, () => ({ params: prepare() }));
        new AuditStore(this.#deps.db).record({ actor: ACTOR, action: `cluster.${type}`, target: cluster.name, result: 'ok' });
        return true;
      })
      .immediate();
    if (planned) this.#worker.wake();
    return planned;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const timer of this.#timers) clearInterval(timer);
    for (const node of this.#open) node.close();
    await Promise.all(this.#working);
  }
}

