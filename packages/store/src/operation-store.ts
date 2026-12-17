import {
  canTransition,
  NotFoundError,
  ClusterBusyError,
  type NewOperation,
  type OperationRecord,
  type OperationStatus,
  type OperationStore,
  type StepStatus,
} from '@dbpilot/core';
import BetterSqlite3 from 'better-sqlite3';
import type { Database } from './database.ts';

interface OperationRow {
  id: string;
  cluster_id: string;
  type: string;
  status: OperationStatus;
  requested_by: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface OperationView extends OperationRecord {
  createdAt: string;
  updatedAt: string;
}

/** What an operation was asked to do. `secretSealed` is removed when it succeeds. */
export interface OperationInput {
  params: Record<string, unknown>;
  secretSealed: Buffer | null;
}

export class SqliteOperationStore implements OperationStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  create(op: NewOperation, { params, secretSealed }: OperationInput = { params: {}, secretSealed: null }): void {
    this.#write(() => {
      const now = new Date().toISOString();
      this.#db
        .prepare(
          `INSERT INTO operations (id, cluster_id, type, status, requested_by, created_at, updated_at, params, secret_sealed)
           VALUES (?, ?, ?, 'planned', ?, ?, ?, ?, ?)`,
        )
        .run(op.id, op.clusterId, op.type, op.requestedBy, now, now, JSON.stringify(params), secretSealed);
      const addStep = this.#db.prepare(
        "INSERT INTO operation_steps (operation_id, position, key, status) VALUES (?, ?, ?, 'pending')",
      );
      op.stepKeys.forEach((key, position) => addStep.run(op.id, position, key));
      this.#event(op.id, 'Planned');
    });
  }

  get(id: string): OperationRecord {
    return this.#db.transaction(() => this.#record(this.#row(id)))();
  }

  /** For people: the operation with its times. */
  view(id: string): OperationView {
    return this.#db.transaction(() => this.#view(this.#row(id)))();
  }

  input(id: string): OperationInput {
    const row = this.#db
      .prepare('SELECT params, secret_sealed AS secretSealed FROM operations WHERE id = ?')
      .get(id) as { params: string; secretSealed: Buffer | null } | undefined;
    if (!row) throw new NotFoundError(`Operation ${id} not found`);
    return { params: JSON.parse(row.params) as Record<string, unknown>, secretSealed: row.secretSealed };
  }

  /** The operation that keeps a cluster busy: one that waits to start, works, or needs a decision. */
  unfinished(clusterId: string): OperationView | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM operations WHERE cluster_id = ?
         AND status IN ('planned', 'running', 'unknown', 'needs_operator') ORDER BY rowid LIMIT 1`,
      )
      .get(clusterId) as OperationRow | undefined;
    return row && this.#view(row);
  }

  latest(clusterId: string): OperationView | undefined {
    const row = this.#db
      .prepare('SELECT * FROM operations WHERE cluster_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(clusterId) as OperationRow | undefined;
    return row && this.#view(row);
  }

  /** Operations with this status, oldest first. */
  withStatus(status: OperationStatus): string[] {
    return this.#db.prepare('SELECT id FROM operations WHERE status = ? ORDER BY rowid').pluck().all(status) as string[];
  }

  /** The newest operations first. */
  list(limit: number): OperationView[] {
    return this.#db.transaction(() => {
      const rows = this.#db
        .prepare('SELECT * FROM operations ORDER BY created_at DESC, rowid DESC LIMIT ?')
        .all(limit) as OperationRow[];
      return rows.map((row) => this.#view(row));
    })();
  }

  setStatus(id: string, to: OperationStatus, error?: string): void {
    this.#write(() => {
      const row = this.#row(id);
      if (row.status === 'running' && to === 'running') {
        throw new ClusterBusyError(`Operation ${id} is already running`);
      }
      if (!canTransition(row.status, to)) {
        throw new Error(`Operation ${id} cannot change from ${row.status} to ${to}`);
      }
      try {
        this.#db
          .prepare(
            `UPDATE operations SET status = @to, error = @error, updated_at = @now,
             secret_sealed = CASE WHEN @to IN ('succeeded', 'cancelled') THEN NULL ELSE secret_sealed END WHERE id = @id`,
          )
          .run({ to, error: to === 'running' ? null : (error ?? row.error), now: new Date().toISOString(), id });
        const label = to.charAt(0).toUpperCase() + to.slice(1).replace('_', ' ');
        this.#event(id, to === 'running' || !error ? label : `${label}: ${error}`);
      } catch (cause) {
        // The index one_active_operation is the cluster lock.
        if (cause instanceof BetterSqlite3.SqliteError && cause.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw new ClusterBusyError(`Cluster ${row.cluster_id} already has an active operation`, {
            cause,
          });
        }
        throw cause;
      }
    });
  }

  /** Refused unless the operation is running, so a late writer cannot change its record. */
  setStep(id: string, key: string, status: StepStatus): void {
    this.#write(() => {
      const operation = this.#row(id);
      if (operation.status !== 'running') {
        throw new Error(`Operation ${id} is ${operation.status}, so its steps cannot change`);
      }
      const { changes } = this.#db
        .prepare('UPDATE operation_steps SET status = ? WHERE operation_id = ? AND key = ?')
        .run(status, id, key);
      if (changes === 0) throw new Error(`Step ${key} of operation ${id} not found`);
      this.#event(id, `Step ${key}: ${status}`);
    });
  }

  /** What happened to one operation, oldest first. Times in milliseconds. */
  events(operationId: string): { at: number; message: string }[] {
    return this.#db.prepare('SELECT at, message FROM operation_events WHERE operation_id = ? ORDER BY rowid')
      .all(operationId) as { at: number; message: string }[];
  }

  /** Newest first. `contains` is plain text, without wildcards, and ignores case. */
  searchEvents({ contains, clusterId, limit }: { contains: string; clusterId?: string; limit: number }) {
    const pattern = `%${contains.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.#db.prepare(`SELECT e.operation_id AS operationId, o.type, o.cluster_id AS clusterId, e.at, e.message
      FROM operation_events e JOIN operations o ON o.id = e.operation_id
      WHERE e.message LIKE ? ESCAPE '\\' AND (? IS NULL OR o.cluster_id = ?) ORDER BY e.rowid DESC LIMIT ?`)
      .all(pattern, clusterId ?? null, clusterId ?? null, limit) as
      { operationId: string; type: string; clusterId: string; at: number; message: string }[];
  }

  #event(operationId: string, message: string): void {
    this.#db.prepare('INSERT INTO operation_events (operation_id, at, message) VALUES (?, ?, ?)').run(operationId, Date.now(), message);
  }

  /** Call only while holding the controller lease, or it interrupts another controller's work. */
  markInterrupted(): string[] {
    return this.#write(() => {
      const ids = this.#db
        .prepare("UPDATE operations SET status = 'unknown', updated_at = ? WHERE status = 'running' RETURNING id")
        .pluck()
        .all(new Date().toISOString()) as string[];
      for (const id of ids) this.#event(id, 'Unknown: the controller stopped during a step');
      return ids;
    });
  }

  /** Takes the lease, or renews it for the same owner. */
  acquireLease(owner: string, nowMs: number, ttlMs: number): boolean {
    return this.#write(() => {
      const { changes } = this.#db
        .prepare(
          `INSERT INTO controller_lease (id, owner, expires_at) VALUES (1, @owner, @expiresAt)
           ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
           WHERE controller_lease.owner = excluded.owner OR controller_lease.expires_at <= @nowMs`,
        )
        .run({ owner, nowMs, expiresAt: nowMs + ttlMs });
      return changes === 1;
    });
  }

  leaseHolder(nowMs: number): string | undefined {
    return this.#db
      .prepare('SELECT owner FROM controller_lease WHERE expires_at > ?')
      .pluck()
      .get(nowMs) as string | undefined;
  }

  releaseLease(owner: string): void {
    this.#write(() => {
      this.#db.prepare('DELETE FROM controller_lease WHERE owner = ?').run(owner);
    });
  }

  #record(row: OperationRow): OperationRecord {
    const steps = this.#db
      .prepare('SELECT key, status FROM operation_steps WHERE operation_id = ? ORDER BY position')
      .all(row.id) as { key: string; status: StepStatus }[];
    return {
      id: row.id,
      clusterId: row.cluster_id,
      type: row.type,
      status: row.status,
      requestedBy: row.requested_by,
      error: row.error,
      steps,
    };
  }

  #view(row: OperationRow): OperationView {
    return { ...this.#record(row), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  #row(id: string): OperationRow {
    const row = this.#db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as
      | OperationRow
      | undefined;
    if (!row) throw new NotFoundError(`Operation ${id} not found`);
    return row;
  }

  #write<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }
}
