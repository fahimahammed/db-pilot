import { ConflictError, NotFoundError } from '@dbpilot/core';
import BetterSqlite3 from 'better-sqlite3';
import type { Database } from './database.ts';

export type ClusterStatus = 'creating' | 'ready' | 'deleting' | 'deleted';
/** `saving` and `deleting` mean: wanted, but not yet confirmed on the server. */
export type ItemState = 'saving' | 'ready' | 'deleting';

export interface ClusterRecord {
  id: string;
  /** Also the name of the replica set. */
  name: string;
  status: ClusterStatus;
  version: string;
  maxConnections: number;
  /** The DNS zone that its names were published in. */
  zone: string | null;
  caCertificate: string;
  caKeySealed: Buffer;
  /** Passwords of dbpilot's own MongoDB accounts. */
  accountsSealed: Buffer;
  createdAt: string;
}
/** `joining` until it has its place in the replica set. `removed` keeps its number and server used. */
export type NodeState = 'joining' | 'member' | 'removed';
export interface NodeRecord {
  id: string;
  clusterId: string;
  /** Starts at 1. Its name is n1, and its id in the replica set is one less. */
  number: number;
  state: NodeState;
  serverId: string;
  /** On a network interface of the server. MongoDB listens here. */
  address: string;
  /** What applications connect to. Differs from `address` behind a provider's NAT, as on EC2. */
  publicAddress: string;
  hostname: string | null;
  certificate: string;
  keySealed: Buffer;
  /** Of the certificate that MongoDB uses now. */
  certificateExpiresAt: number;
}
export type NewNode = Omit<NodeRecord, 'number' | 'state'>;
export interface Election {
  clusterId: string;
  /** MongoDB counts its elections. */
  term: number;
  primary: string;
  /** By the clock of MongoDB. */
  at: number;
  /** When dbpilot noticed it. */
  seenAt: number;
}
export interface DbUserRecord {
  clusterId: string;
  username: string;
  database: string;
  role: 'read' | 'readWrite';
  state: ItemState;
}
export interface AccessRule {
  id: string;
  clusterId: string;
  purpose: 'database' | 'ssh';
  /** A network such as 10.0.0.5/32, or a domain. */
  value: string;
  note: string;
  /** The networks that the firewall gets. For a domain these are its last known addresses. */
  resolved: string[];
  resolvedAt: string | null;
  state: ItemState;
}
/** When dbpilot may update MongoDB by itself. Times in UTC. */
export interface Maintenance {
  clusterId: string;
  /** 0 is Sunday. */
  weekday: number;
  hour: number;
  auto: boolean;
  /** With one server, an update stops the database for some seconds. */
  allowDowntime: boolean;
  /** No automatic update before this time, in milliseconds. */
  notBefore: number | null;
  /** When the window was last used, also when the update was skipped. */
  lastRunAt: number | null;
}
export interface DnsSettings {
  zone: string;
  zoneId: string;
  tokenSealed: Buffer;
}

const CLUSTER = `SELECT id, name, status, version, max_connections AS maxConnections, zone,
  ca_certificate AS caCertificate, ca_key_sealed AS caKeySealed, accounts_sealed AS accountsSealed,
  created_at AS createdAt FROM clusters`;
const NODE = `SELECT id, cluster_id AS clusterId, number, state, server_id AS serverId, address, public_address AS publicAddress,
  hostname, certificate, key_sealed AS keySealed, certificate_expires_at AS certificateExpiresAt FROM nodes`;
const USER = 'SELECT cluster_id AS clusterId, username, database, role, state FROM db_users';
const RULE = `SELECT id, cluster_id AS clusterId, purpose, value, note, resolved, resolved_at AS resolvedAt, state
  FROM access_rules`;
type RuleRow = Omit<AccessRule, 'resolved'> & { resolved: string };

/** Desired state of clusters. What a server really does is always asked from the server. */
export class ClusterStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  create(cluster: Omit<ClusterRecord, 'status' | 'createdAt' | 'zone'>, nodes: readonly NewNode[]): void {
    this.#unique('This name or this server is already in use', () =>
      this.#db.transaction(() => {
        this.#db
          .prepare(
            `INSERT INTO clusters (id, name, status, version, max_connections, ca_certificate, ca_key_sealed, accounts_sealed, created_at)
             VALUES (@id, @name, 'creating', @version, @maxConnections, @caCertificate, @caKeySealed, @accountsSealed, @createdAt)`,
          )
          .run({ ...cluster, createdAt: new Date().toISOString() });
        for (const node of nodes) this.#insertNode(node);
      })());
  }

  /** The number that `addMember` will give. */
  nextNumber(clusterId: string): number {
    return this.#db.prepare('SELECT coalesce(max(number), 0) + 1 FROM nodes WHERE cluster_id = ?').pluck().get(clusterId) as number;
  }

  addMember(node: NewNode): NodeRecord {
    this.#unique('This server already holds the data of a database. Use a new server', () => this.#insertNode(node));
    return this.member(node.id);
  }

  #insertNode(node: NewNode): void {
    this.#db
      .prepare(
        `INSERT INTO nodes (id, cluster_id, number, state, server_id, address, public_address, hostname, certificate, key_sealed, certificate_expires_at)
         VALUES (@id, @clusterId, @number, 'joining', @serverId, @address, @publicAddress, @hostname, @certificate, @keySealed, @certificateExpiresAt)`,
      )
      .run({ ...node, number: this.nextNumber(node.clusterId) });
  }

  list(): ClusterRecord[] {
    return this.#db.prepare(`${CLUSTER} WHERE status <> 'deleted' ORDER BY name`).all() as ClusterRecord[];
  }

  get(id: string): ClusterRecord {
    return this.#found(this.#db.prepare(`${CLUSTER} WHERE id = ?`).get(id));
  }

  getByName(name: string): ClusterRecord {
    return this.#found(this.#db.prepare(`${CLUSTER} WHERE name = ? AND status <> 'deleted'`).get(name));
  }

  setStatus(id: string, status: ClusterStatus): void {
    this.#db.prepare('UPDATE clusters SET status = ? WHERE id = ?').run(status, id);
  }

  setAccounts(id: string, accountsSealed: Buffer): void {
    this.#db.prepare('UPDATE clusters SET accounts_sealed = ? WHERE id = ?').run(accountsSealed, id);
  }

  setVersion(id: string, version: string): void {
    this.#db.prepare('UPDATE clusters SET version = ? WHERE id = ?').run(version, id);
  }

  setMaxConnections(id: string, maxConnections: number): void {
    this.#db.prepare('UPDATE clusters SET max_connections = ? WHERE id = ?').run(maxConnections, id);
  }

  setZone(id: string, zone: string | null): void {
    this.#db.prepare('UPDATE clusters SET zone = ? WHERE id = ?').run(zone, id);
  }

  /** Without those that were removed, by number. Every database has at least one. */
  members(clusterId: string): NodeRecord[] {
    return this.#db.prepare(`${NODE} WHERE cluster_id = ? AND state <> 'removed' ORDER BY number`).all(clusterId) as NodeRecord[];
  }

  member(id: string): NodeRecord {
    const row = this.#db.prepare(`${NODE} WHERE id = ?`).get(id) as NodeRecord | undefined;
    if (!row) throw new NotFoundError('This server is not part of the database');
    return row;
  }

  setNodeState(id: string, state: NodeState): void {
    this.#db.prepare('UPDATE nodes SET state = ? WHERE id = ?').run(state, id);
  }

  /** Returns whether it was new. */
  saveElection(e: Election): boolean {
    return this.#db
      .prepare(
        `INSERT INTO elections (cluster_id, term, primary_name, at, seen_at)
         VALUES (@clusterId, @term, @primary, @at, @seenAt) ON CONFLICT (cluster_id, term) DO NOTHING`,
      )
      .run(e).changes === 1;
  }

  /** The newest first. */
  elections(clusterId: string, limit: number): Election[] {
    return this.#db
      .prepare(
        `SELECT cluster_id AS clusterId, term, primary_name AS "primary", at, seen_at AS seenAt
         FROM elections WHERE cluster_id = ? ORDER BY term DESC LIMIT ?`,
      )
      .all(clusterId, limit) as Election[];
  }

  /** Also the name of a deleted cluster. */
  nameOf(id: string): string | null {
    const name = this.#db.prepare('SELECT name FROM clusters WHERE id = ?').pluck().get(id);
    return (name as string | undefined) ?? null;
  }

  /** The cluster that uses, or used, this server. */
  clusterOnServer(serverId: string): { name: string; status: ClusterStatus; clusterId: string; nodeId: string; nodeState: NodeState } | undefined {
    return this.#db
      .prepare(
        `SELECT c.name, c.status, c.id AS clusterId, n.id AS nodeId, n.state AS nodeState
         FROM nodes n JOIN clusters c ON c.id = n.cluster_id WHERE n.server_id = ?`,
      )
      .get(serverId) as
      | { name: string; status: ClusterStatus; clusterId: string; nodeId: string; nodeState: NodeState }
      | undefined;
  }

  /** Frees the server for a new database. Only for a server whose data was removed. */
  removeNode(id: string): void {
    this.#db.prepare("DELETE FROM nodes WHERE id = ? AND (state = 'removed' OR cluster_id IN (SELECT id FROM clusters WHERE status = 'deleted'))").run(id);
  }

  /** The certificate that MongoDB should use. Its end date is saved later, when it is in use. */
  setCertificate(nodeId: string, c: Pick<NodeRecord, 'hostname' | 'certificate' | 'keySealed'>): void {
    this.#db
      .prepare(
        'UPDATE nodes SET hostname = @hostname, certificate = @certificate, key_sealed = @keySealed WHERE id = @nodeId',
      )
      .run({ ...c, nodeId });
  }

  setCertificateExpiry(nodeId: string, expiresAt: number): void {
    this.#db.prepare('UPDATE nodes SET certificate_expires_at = ? WHERE id = ?').run(expiresAt, nodeId);
  }

  users(clusterId: string): DbUserRecord[] {
    return this.#db.prepare(`${USER} WHERE cluster_id = ? ORDER BY username`).all(clusterId) as DbUserRecord[];
  }

  user(clusterId: string, username: string): DbUserRecord {
    const row = this.#db.prepare(`${USER} WHERE cluster_id = ? AND username = ?`).get(clusterId, username);
    if (!row) throw new NotFoundError('This database user does not exist');
    return row as DbUserRecord;
  }

  addUser(u: Omit<DbUserRecord, 'state'>): void {
    this.#unique(`A user named ${u.username} already exists`, () =>
      this.#db
        .prepare(
          `INSERT INTO db_users (cluster_id, username, database, role, state, created_at)
           VALUES (@clusterId, @username, @database, @role, 'saving', @createdAt)`,
        )
        .run({ ...u, createdAt: new Date().toISOString() }));
  }

  /** A user that was already in restored data. */
  adoptUser(u: Omit<DbUserRecord, 'state'>): void {
    this.#db
      .prepare(
        `INSERT INTO db_users (cluster_id, username, database, role, state, created_at)
         VALUES (@clusterId, @username, @database, @role, 'ready', @createdAt) ON CONFLICT (cluster_id, username) DO NOTHING`,
      )
      .run({ ...u, createdAt: new Date().toISOString() });
  }

  setUserState(clusterId: string, username: string, state: ItemState): void {
    this.#db
      .prepare('UPDATE db_users SET state = ? WHERE cluster_id = ? AND username = ?')
      .run(state, clusterId, username);
  }

  removeUser(clusterId: string, username: string): void {
    this.#db.prepare('DELETE FROM db_users WHERE cluster_id = ? AND username = ?').run(clusterId, username);
  }

  rules(clusterId: string): AccessRule[] {
    const rows = this.#db
      .prepare(`${RULE} WHERE cluster_id = ? ORDER BY created_at, rowid`)
      .all(clusterId) as RuleRow[];
    return rows.map((row) => ({ ...row, resolved: JSON.parse(row.resolved) as string[] }));
  }

  addRule(r: Omit<AccessRule, 'state'>): void {
    this.#unique(`${r.value} is already on the list`, () =>
      this.#db
        .prepare(
          `INSERT INTO access_rules (id, cluster_id, purpose, value, note, resolved, resolved_at, state, created_at)
           VALUES (@id, @clusterId, @purpose, @value, @note, @resolved, @resolvedAt, 'saving', @createdAt)`,
        )
        .run({ ...r, resolved: JSON.stringify(r.resolved), createdAt: new Date().toISOString() }));
  }

  markRuleDeleting(clusterId: string, id: string): void {
    const { changes } = this.#db
      .prepare("UPDATE access_rules SET state = 'deleting' WHERE cluster_id = ? AND id = ?")
      .run(clusterId, id);
    if (changes === 0) throw new NotFoundError('This access rule does not exist');
  }

  setResolved(id: string, resolved: string[], at: string): void {
    this.#db
      .prepare('UPDATE access_rules SET resolved = ?, resolved_at = ? WHERE id = ?')
      .run(JSON.stringify(resolved), at, id);
  }

  /** After the firewall has exactly the wanted rules. */
  rulesApplied(clusterId: string): void {
    this.#db.transaction(() => {
      this.#db.prepare("DELETE FROM access_rules WHERE cluster_id = ? AND state = 'deleting'").run(clusterId);
      this.#db.prepare("UPDATE access_rules SET state = 'ready' WHERE cluster_id = ?").run(clusterId);
    })();
  }

  dns(): DnsSettings | undefined {
    return this.#db
      .prepare('SELECT zone, zone_id AS zoneId, token_sealed AS tokenSealed FROM dns_settings')
      .get() as DnsSettings | undefined;
  }

  maintenance(clusterId: string): Maintenance | undefined {
    const row = this.#db.prepare(`SELECT cluster_id AS clusterId, weekday, hour, auto, allow_downtime AS allowDowntime,
      not_before AS notBefore, last_run_at AS lastRunAt FROM maintenance WHERE cluster_id = ?`).get(clusterId) as
      (Omit<Maintenance, 'auto' | 'allowDowntime'> & { auto: number; allowDowntime: number }) | undefined;
    return row && { ...row, auto: row.auto === 1, allowDowntime: row.allowDowntime === 1 };
  }

  setMaintenance(m: Maintenance): void {
    this.#db.prepare(`INSERT INTO maintenance (cluster_id, weekday, hour, auto, allow_downtime, not_before, last_run_at)
      VALUES (@clusterId, @weekday, @hour, @auto, @allowDowntime, @notBefore, @lastRunAt)
      ON CONFLICT (cluster_id) DO UPDATE SET weekday = excluded.weekday, hour = excluded.hour, auto = excluded.auto,
        allow_downtime = excluded.allow_downtime, not_before = excluded.not_before`)
      .run({ ...m, auto: m.auto ? 1 : 0, allowDowntime: m.allowDowntime ? 1 : 0 });
  }

  markMaintenanceRun(clusterId: string, at: number): void {
    this.#db.prepare('UPDATE maintenance SET last_run_at = ? WHERE cluster_id = ?').run(at, clusterId);
  }

  saveDns(s: DnsSettings): void {
    this.#db
      .prepare(
        `INSERT INTO dns_settings (id, zone, zone_id, token_sealed) VALUES (1, @zone, @zoneId, @tokenSealed)
         ON CONFLICT (id) DO UPDATE SET zone = excluded.zone, zone_id = excluded.zone_id, token_sealed = excluded.token_sealed`,
      )
      .run(s);
  }

  #found(row: unknown): ClusterRecord {
    if (!row) throw new NotFoundError('This database does not exist');
    return row as ClusterRecord;
  }

  #unique(message: string, work: () => void): void {
    try {
      work();
    } catch (cause) {
      const taken = cause instanceof BetterSqlite3.SqliteError &&
        ['SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY'].includes(cause.code);
      if (taken) throw new ConflictError(message, { cause });
      throw cause;
    }
  }
}
