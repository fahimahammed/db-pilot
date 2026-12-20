import type { SendMail } from './mail.ts';
import { randomUUID } from 'node:crypto';
import { ClusterBusyError, ConflictError, type OperationStatus, redact, runOperation, safeText } from '@dbpilot/core';
import { AuditStore, type ClusterRecord, ClusterStore, type Database, type KeyRing, type NodeRecord, ServerStore, SqliteOperationStore } from '@dbpilot/store';
import { DatabaseNode, type NodeDeps } from './node.ts';
import { buildSteps, type OperationType } from './operations.ts';
import { secretContext, type StepContext } from './tools.ts';

export interface ClusterDeps extends NodeDeps {
  db: Database;
  keys: KeyRing;
  now: () => number;
  fetch: typeof fetch;
  importsDir: string;
  /** The addresses of a domain now. Fails when there is no answer. */
  resolve(domain: string): Promise<string[]>;
  log(message: string, error?: unknown): void;
  wait?: (ms: number) => Promise<unknown>;
  /** Tests replace the SMTP client. */
  sendMail?: SendMail;
}

const LOOK_MS = 5_000;
const RETRY_UNKNOWN_MS = 60_000;

export interface StartInput {
  params?: Record<string, unknown>;
  secret?: string;
}

/** Saves an operation for the worker. Call it in the transaction that also writes the audit record. */
export function planOperation(
  deps: Pick<ClusterDeps, 'db' | 'keys'>,
  clusterId: string,
  type: OperationType,
  requestedBy: string,
  /** Saves the wanted state. It runs only when nothing else is unfinished. */
  prepare: () => StartInput | undefined = () => undefined,
): string {
  const store = new SqliteOperationStore(deps.db);
  const busy = store.unfinished(clusterId);
  if (busy) {
    throw new ConflictError(`Another operation (${busy.type}) is not finished yet. Open it under Operations`);
  }
  const { params = {}, secret } = prepare() ?? {};
  const id = randomUUID();
  const secretSealed = secret === undefined ? null : deps.keys.seal(secret, secretContext.operation(id));
  store.create({ id, clusterId, type, requestedBy, stepKeys: STEP_KEYS[type] }, { params, secretSealed });
  return id;
}

const PREPARE = ['check-server', 'install-helper', 'prepare-system', 'install-mongodb'];
const BUILD = [...PREPARE, 'set-firewall', 'configure-mongodb', 'start-replica-set', 'create-accounts'];
const JOIN = ['check-network', 'join-without-vote', 'copy-data', 'give-votes'];
const ADD = [
  'check-members', ...PREPARE, 'open-firewall', 'configure-mongodb', 'publish-names', ...JOIN, 'install-backup-agent', 'connect-storage',
];
const LEAVE = ['check-removal', 'move-primary', 'remove-from-set', 'stop-old-server', 'forget-old-server', 'set-firewall', 'update-names'];

/** Steps have fixed keys, so they can be listed without a server. A test compares them with the plans. */
export const STEP_KEYS: Record<OperationType, string[]> = {
  create: [...BUILD, 'verify', 'limit-root-access', 'finish'],
  'create-set': [...BUILD, ...JOIN, 'verify', 'limit-root-access', 'finish'],
  grow: [...ADD, 'publish-dns', 'verify', 'limit-root-access', 'finish'],
  'replace-member': [...ADD, ...LEAVE, 'publish-dns', 'verify', 'limit-root-access', 'finish'],
  'remove-member': ['check-removal', 'give-votes', ...LEAVE.slice(1), 'publish-dns', 'verify', 'finish'],
  switchover: ['check-members', 'step-down', 'verify'],
  recover: ['check-others-are-gone', 'lock-others-out', 'force-one-member', 'forget-others', 'update-names', 'publish-dns', 'verify', 'finish'],
  'backup-setup': [
    'protect-storage', 'install-helper', 'install-backup-agent', 'create-backup-account', 'connect-storage',
    'first-backup', 'check-backup', 'limit-root-access', 'finish',
  ],
  'backup-settings': ['protect-storage'],
  backup: ['run-backup', 'check-backup', 'keep-backup'],
  restore: [
    'check-source', ...BUILD, 'verify', 'install-backup-agent', 'create-backup-account', 'connect-storage', 'restore-data',
    'own-passwords', 'check-data', 'limit-root-access', 'finish',
  ],
  access: ['set-firewall', 'finish'],
  'firewall-test': ['lock-out-and-return'],
  connections: ['configure-mongodb'],
  update: ['check-members', 'install-helper', 'update-mongodb', 'verify', 'finish'],
  certificate: ['issue-certificate', 'install-certificate', 'use-certificate', 'finish'],
  dns: ['issue-certificate', 'install-certificate', 'use-certificate', 'publish-dns', 'rename-member', 'finish'],
  'save-user': ['save-user', 'finish'],
  'delete-user': ['delete-user', 'finish'],
  import: ['check-target', 'restore-archive', 'remove-import-user', 'check-data'],
  delete: ['last-backup', 'check-backup', 'keep-backup', 'remove-dns', 'stop-mongodb', 'close-firewall', 'finish'],
  'reset-server': ['wipe-server', 'finish'],
  forget: ['remove-dns', 'finish'],
};

/** Runs saved operations: one at a time for each cluster, several clusters at once. */
export class Worker {
  readonly #deps: ClusterDeps;
  readonly #store: SqliteOperationStore;
  readonly #running = new Map<string, { nodes: Map<string, DatabaseNode>; done: Promise<void> }>();
  readonly #asked = new Set<string>();
  readonly #triedAt = new Map<string, number>();
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  /** After an operation ended or paused. */
  onFinished: () => void = () => {};

  constructor(deps: ClusterDeps) {
    this.#deps = deps;
    this.#store = new SqliteOperationStore(deps.db);
  }

  /** Call only while holding the controller lease. */
  start(): void {
    this.#store.markInterrupted();
    this.#timer = setInterval(() => this.wake(), LOOK_MS);
    this.wake();
  }

  /** Continues an operation that failed or needs a person. */
  resume(id: string): void {
    const operation = this.#store.get(id);
    if (!['failed', 'needs_operator', 'unknown'].includes(operation.status)) {
      throw new ConflictError('This operation does not wait for anyone');
    }
    // Later operations may have changed what this one would continue with.
    if (this.#store.latest(operation.clusterId)?.id !== id) {
      throw new ConflictError('A newer operation ran after this one. Start the change again instead');
    }
    this.#asked.add(id);
  }

  /**
   * Ends an unfinished operation whose server will never answer again. Only for the case that a
   * person says so: with a server that still exists, this would leave work half done.
   */
  abandon(clusterId: string): void {
    const operation = this.unfinished(clusterId);
    if (!operation) return;
    if (this.#running.has(clusterId) || operation.status === 'running') {
      throw new ConflictError('An operation is trying to reach the server at this moment. Try again in a minute');
    }
    if (operation.status === 'planned') return this.#store.setStatus(operation.id, 'cancelled');
    this.#store.setStatus(operation.id, 'running');
    this.#store.setStatus(operation.id, 'failed', 'Stopped, because the server is gone');
  }

  /** Waits to start, runs, or needs a decision. */
  unfinished(clusterId: string) {
    return this.#store.unfinished(clusterId);
  }

  latest(clusterId: string) {
    return this.#store.latest(clusterId);
  }

  isBusy(clusterId: string): boolean {
    return this.unfinished(clusterId) !== undefined;
  }

  wake(): void {
    if (this.#stopped) return;
    try {
      const due = this.#store
        .withStatus('unknown')
        .filter((id) => this.#deps.now() - (this.#triedAt.get(id) ?? 0) >= RETRY_UNKNOWN_MS);
      const ids = new Set([...this.#asked, ...due, ...this.#store.withStatus('planned')]);
      this.#asked.clear();
      for (const id of ids) {
        const { clusterId } = this.#store.get(id);
        if (!this.#running.has(clusterId)) this.#begin(id, clusterId);
      }
    } catch (error) {
      this.#deps.log('The worker could not look for operations', error);
    }
  }

  #begin(id: string, clusterId: string): void {
    const cluster = new ClusterStore(this.#deps.db).get(clusterId);
    const nodes = new Map<string, DatabaseNode>();
    const done = this.#run(id, cluster, nodes)
      .catch((error: unknown) => this.#deps.log(`Operation ${id} stopped unexpectedly`, error))
      .finally(() => {
        for (const node of nodes.values()) node.close();
        this.#running.delete(clusterId);
        this.#triedAt.set(id, this.#deps.now());
        this.wake();
        if (!this.#stopped) this.onFinished();
      });
    this.#running.set(clusterId, { nodes, done });
  }

  async #run(id: string, cluster: ClusterRecord, nodes: Map<string, DatabaseNode>): Promise<void> {
    const servers = new ServerStore(this.#deps.db);
    const openNode = (record: NodeRecord): DatabaseNode => {
      const known = nodes.get(record.id) ?? new DatabaseNode(servers.get(record.serverId), this.#deps);
      nodes.set(record.id, known);
      // A step that is still on its way while dbpilot stops must not open a new connection.
      if (this.#stopped) known.close();
      return known;
    };
    const operation = this.#store.get(id);
    const secrets: string[] = [];
    let status: OperationStatus;
    try {
      const { params, secretSealed } = this.#store.input(id);
      const secret = secretSealed && this.#deps.keys.unseal(secretSealed, secretContext.operation(id));
      const { db, keys, now, fetch, importsDir, wait } = this.#deps;
      const context: StepContext = {
        db, keys, now, fetch, importsDir, operationId: id, cluster, open: openNode, params, secret, secrets, ...(wait && { wait }),
      };
      status = await runOperation(new CleanStore(this.#store), id, buildSteps(operation.type, context), secrets);
    } catch (error) {
      if (error instanceof ClusterBusyError) return;
      if (this.#store.get(id).status === 'running') throw error;
      // Its plan cannot be built, for example because its user was removed. Waiting would not help.
      this.#store.setStatus(id, 'running');
      this.#store.setStatus(id, 'failed', safeText(redact(error instanceof Error ? error.message : String(error), secrets)));
      status = 'failed';
    }
    if (status === 'unknown' && operation.status === 'unknown') return;
    new AuditStore(this.#deps.db).record({
      actor: operation.requestedBy, action: `operation.${operation.type}`, target: cluster.name,
      result: status === 'succeeded' ? 'ok' : 'failed',
    });
  }

  /** Cuts the connections. Interrupted steps are checked again at the next start. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    for (const { nodes } of this.#running.values()) for (const node of nodes.values()) node.close();
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }
}

/** Servers can put anything in an error, so it is cleaned before it is saved. */
class CleanStore {
  readonly #store: SqliteOperationStore;
  constructor(store: SqliteOperationStore) {
    this.#store = store;
  }
  create: SqliteOperationStore['create'] = (...args) => this.#store.create(...args);
  get(id: string) {
    return this.#store.get(id);
  }
  setStatus(id: string, to: OperationStatus, error?: string): void {
    this.#store.setStatus(id, to, error === undefined ? undefined : safeText(error));
  }
  setStep: SqliteOperationStore['setStep'] = (...args) => this.#store.setStep(...args);
  markInterrupted(): string[] {
    return this.#store.markInterrupted();
  }
}

