import { setTimeout as sleep } from 'node:timers/promises';
import type { Step } from '@dbpilot/core';
import { BackupStore, type ClusterRecord, ClusterStore, type Database, type KeyRing, type NodeRecord } from '@dbpilot/store';
import { Cloudflare } from './dns.ts';
import { LoginRefusedError, type Mongo, type MongoLogin } from './mongo.ts';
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
  node: DatabaseNode;
  params: Record<string, unknown>;
  secret: string | null;
  /** Everything here is hidden in errors. Steps can add to it. */
  secrets: string[];
}

export type Plan = (c: Tools) => Step[];
export type Answer = 'done' | 'not_done' | 'unsure';

/** What the steps share. Desired state is read again for each step, never remembered. */
export class Tools {
  readonly c: StepContext;
  readonly clusters: ClusterStore;
  readonly backups: BackupStore;
  readonly wait: (ms: number) => Promise<unknown>;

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
  get member(): NodeRecord {
    return this.clusters.node(this.c.cluster.id);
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
  as<T>(login: MongoLogin | null, work: (m: Mongo) => Promise<T>): Promise<T> {
    return this.c.node.mongo(this.cluster.caCertificate, login, work);
  }
  asAdmin<T>(work: (m: Mongo) => Promise<T>): Promise<T> {
    return this.as({ username: ADMIN, password: this.accounts().admin }, work);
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
  async helper(op: string, args: object = {}, timeoutMs?: number): Promise<void> {
    await this.c.node.installHelper();
    await this.c.node.helper(this.c.operationId, op, args, timeoutMs === undefined ? {} : { timeoutMs });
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
export const helperStep = (t: Tools, key: string, op: string, args: object, timeoutMs: number): Step => ({
  key,
  run: () => t.helper(op, args, timeoutMs),
  check: async () => ((await t.c.node.status()).receipts[op]?.argsSha256 === argsHash(args) ? 'done' : 'not_done'),
});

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
