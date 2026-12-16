import { safeText } from '@dbpilot/core';
import { AuditStore, type ClusterRecord, ClusterStore, ServerStore } from '@dbpilot/store';
import { type Metrics, type Sample, takeSample } from './metrics.ts';
import { DatabaseNode } from './node.ts';
import { type Accounts, secretContext } from './operations.ts';
import { type ClusterDeps, planOperation, type Worker } from './worker.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RENEW_BEFORE_MS = 30 * DAY;
const RENEW_RETRY_MS = DAY;
export const MAX_DOMAIN_ADDRESSES = 50;
const ACTOR = 'dbpilot';

export interface Health {
  metrics: Metrics | null;
  /** Why the newest look failed, or null when it worked. `metrics` is then from an earlier look. */
  problem: string | null;
}

/** IPv4 addresses as sorted networks, or an error when there is nothing usable. */
export async function resolveDomain(deps: Pick<ClusterDeps, 'resolve'>, domain: string): Promise<string[]> {
  const found = [...new Set(await deps.resolve(domain))].map((ip) => `${ip}/32`).sort();
  if (found.length === 0) throw new Error(`${domain} has no IPv4 address`);
  if (found.length > MAX_DOMAIN_ADDRESSES) throw new Error(`${domain} has more than ${MAX_DOMAIN_ADDRESSES} addresses`);
  return found;
}

/** Regular work: reads how clusters are, follows domains in access rules, and renews certificates. */
export class Monitor {
  readonly #deps: ClusterDeps;
  readonly #worker: Worker;
  readonly #clusters: ClusterStore;
  readonly #samples = new Map<string, Sample>();
  readonly #problems = new Map<string, string>();
  readonly #renewTriedAt = new Map<string, number>();
  readonly #open = new Set<DatabaseNode>();
  readonly #working = new Set<Promise<void>>();
  #timers: NodeJS.Timeout[] = [];
  #stopped = false;

  constructor(deps: ClusterDeps, worker: Worker) {
    this.#deps = deps;
    this.#worker = worker;
    this.#clusters = new ClusterStore(deps.db);
  }

  start(): void {
    this.#every(MINUTE, () => this.measureAll());
    this.#every(5 * MINUTE, () => this.followDomains());
    this.#every(60 * MINUTE, async () => this.renewCertificates());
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
    return {
      metrics: this.#samples.get(clusterId)?.metrics ?? null,
      problem: this.#problems.get(clusterId) ?? null,
    };
  }

  async measureAll(): Promise<void> {
    await Promise.all(this.#clusters.list().filter((c) => c.status === 'ready').map((c) => this.#measure(c)));
  }

  async #measure(cluster: ClusterRecord): Promise<void> {
    // An operation can restart MongoDB or the firewall. That is not a problem to report.
    if (this.#worker.isBusy(cluster.id) || this.#stopped) return;
    const server = new ServerStore(this.#deps.db).get(this.#clusters.node(cluster.id).serverId);
    const node = new DatabaseNode(server, this.#deps);
    this.#open.add(node);
    try {
      const accounts = JSON.parse(
        this.#deps.keys.unseal(cluster.accountsSealed, secretContext.accounts(cluster.id)),
      ) as Accounts;
      const login = { username: 'dbpilot-monitor', password: accounts.monitor };
      const previous = this.#samples.get(cluster.id);
      this.#samples.set(cluster.id, await takeSample(node, cluster.caCertificate, login, previous, this.#deps.now));
      this.#problems.delete(cluster.id);
    } catch (error) {
      if (!this.#stopped) this.#problems.set(cluster.id, safeText(error instanceof Error ? error.message : String(error)));
    } finally {
      this.#open.delete(node);
      node.close();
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

  renewCertificates(): void {
    const now = this.#deps.now();
    for (const cluster of this.#clusters.list()) {
      if (cluster.status !== 'ready') continue;
      const { certificate, certificateExpiresAt } = this.#clusters.node(cluster.id);
      if (certificateExpiresAt - now > RENEW_BEFORE_MS) continue;
      if (now - (this.#renewTriedAt.get(cluster.id) ?? 0) < RENEW_RETRY_MS) continue;
      const planned = this.#plan(cluster, 'certificate', () => ({ previousCertificate: certificate }));
      if (planned) this.#renewTriedAt.set(cluster.id, now);
    }
  }

  /** Does nothing while the cluster is busy. The next round tries again. */
  #plan(cluster: ClusterRecord, type: 'access' | 'certificate', prepare: () => Record<string, unknown>): boolean {
    const planned = this.#deps.db
      .transaction(() => {
        if (this.#worker.isBusy(cluster.id)) return false;
        const params = prepare();
        planOperation(this.#deps, cluster.id, type, ACTOR, { params });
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

