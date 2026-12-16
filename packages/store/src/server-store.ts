import BetterSqlite3 from 'better-sqlite3';
import type { Database } from './database.ts';

export interface ServerRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  /** Where the private key is. Its content is never stored. */
  keyPath: string;
  /** The fingerprint a person confirmed. */
  hostKey: string;
}

const SELECT = `SELECT id, name, host, port, username, key_path AS keyPath, host_key AS hostKey
  FROM servers`;

export class ServerStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  add(s: ServerRecord): void {
    try {
      this.#db
        .prepare(
          `INSERT INTO servers (id, name, host, port, username, key_path, host_key, created_at)
           VALUES (@id, @name, @host, @port, @username, @keyPath, @hostKey, @createdAt)`,
        )
        .run({ ...s, createdAt: new Date().toISOString() });
    } catch (cause) {
      if (cause instanceof BetterSqlite3.SqliteError && cause.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new Error(`A server named ${s.name} already exists`, { cause });
      }
      throw cause;
    }
  }

  list(): ServerRecord[] {
    return this.#db.prepare(`${SELECT} ORDER BY name`).all() as ServerRecord[];
  }

  getByName(name: string): ServerRecord {
    const row = this.#db.prepare(`${SELECT} WHERE name = ?`).get(name) as ServerRecord | undefined;
    if (!row) throw new Error(`Server ${name} not found`);
    return row;
  }
}
