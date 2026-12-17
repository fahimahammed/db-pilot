import { ConflictError, NotFoundError } from '@dbpilot/core';
import BetterSqlite3 from 'better-sqlite3';
import type { Database } from './database.ts';

export interface ServerRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  /** Exactly one of these is set: a key file on this computer, or an encrypted key. */
  keyPath: string | null;
  keySealed: Buffer | null;
  /** The fingerprint a person confirmed. */
  hostKey: string;
  /** Where it stands, such as a data center. Empty when nobody said it. */
  location: string;
}

const SELECT = `SELECT id, name, host, port, username, key_path AS keyPath, key_sealed AS keySealed, host_key AS hostKey, location
  FROM servers`;

export class ServerStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  add(s: Omit<ServerRecord, 'location'> & { location?: string }): void {
    try {
      this.#db
        .prepare(
          `INSERT INTO servers (id, name, host, port, username, key_path, key_sealed, host_key, location, created_at)
           VALUES (@id, @name, @host, @port, @username, @keyPath, @keySealed, @hostKey, @location, @createdAt)`,
        )
        .run({ location: '', ...s, createdAt: new Date().toISOString() });
    } catch (cause) {
      if (cause instanceof BetterSqlite3.SqliteError && cause.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new ConflictError(`A server named ${s.name} already exists`, { cause });
      }
      throw cause;
    }
  }

  setLocation(id: string, location: string): void {
    this.#db.prepare('UPDATE servers SET location = ? WHERE id = ?').run(location, id);
  }

  list(): ServerRecord[] {
    return this.#db.prepare(`${SELECT} ORDER BY name`).all() as ServerRecord[];
  }

  get(id: string): ServerRecord {
    const row = this.#db.prepare(`${SELECT} WHERE id = ?`).get(id) as ServerRecord | undefined;
    if (!row) throw new NotFoundError('Server not found');
    return row;
  }

  getByName(name: string): ServerRecord {
    const row = this.#db.prepare(`${SELECT} WHERE name = ?`).get(name) as ServerRecord | undefined;
    if (!row) throw new NotFoundError(`Server ${name} not found`);
    return row;
  }
}
