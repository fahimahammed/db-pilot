import type { Database } from './database.ts';

export interface NewAuditEvent {
  /** Email of the user, or a name such as `local command`. */
  actor: string;
  actorId?: string | undefined;
  tokenId?: string | undefined;
  ip?: string | undefined;
  action: string;
  target?: string | undefined;
  result: 'ok' | 'refused' | 'failed';
}

export interface AuditEvent {
  id: number;
  at: string;
  actor: string;
  actorId: string | null;
  tokenId: string | null;
  ip: string | null;
  action: string;
  target: string | null;
  result: string;
}

/** Records can only be added. Triggers in the database refuse changes and deletes. */
export class AuditStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  record(event: NewAuditEvent): void {
    this.#db
      .prepare(
        `INSERT INTO audit_events (at, actor, actor_id, token_id, ip, action, target, result)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        event.actor,
        event.actorId ?? null,
        event.tokenId ?? null,
        event.ip ?? null,
        event.action,
        event.target ?? null,
        event.result,
      );
  }

  list({ before, limit }: { before?: number | undefined; limit: number }): AuditEvent[] {
    return this.#db
      .prepare(
        `SELECT id, at, actor, actor_id AS actorId, token_id AS tokenId, ip, action, target, result
         FROM audit_events WHERE id < ? ORDER BY id DESC LIMIT ?`,
      )
      .all(before ?? Number.MAX_SAFE_INTEGER, limit) as AuditEvent[];
  }
}
