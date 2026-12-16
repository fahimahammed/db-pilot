import { chmodSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

export type Database = BetterSqlite3.Database;

/** Append only. Never edit a migration that has been released. */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL,
    username TEXT NOT NULL, key_path TEXT NOT NULL, host_key TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE operations (
    id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
    requested_by TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX one_active_operation ON operations (cluster_id)
    WHERE status IN ('running', 'unknown', 'needs_operator');
  CREATE TABLE operation_steps (
    operation_id TEXT NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
    position INTEGER NOT NULL, key TEXT NOT NULL, status TEXT NOT NULL,
    PRIMARY KEY (operation_id, key)
  ) STRICT;
  CREATE TABLE controller_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  `,
];

export function openDatabase(dataDir: string): Database {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Do not change an existing folder: other people may be using it.
  if ((statSync(dataDir).mode & 0o077) !== 0) {
    throw new Error(
      `Other users can open ${dataDir}. Use a folder only for dbpilot, then run: chmod 700 ${dataDir}`,
    );
  }
  const file = join(dataDir, 'dbpilot.db');
  // Create the file privately first. SQLite copies its mode to the -wal and -shm files.
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);

  const db = new BetterSqlite3(file);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Migrating under a live controller could break the operations it is running. */
export function assertNoLiveLease(db: Database, nowMs: number): void {
  const tableExists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'controller_lease'")
    .get();
  if (!tableExists) return;
  const owner = db
    .prepare('SELECT owner FROM controller_lease WHERE expires_at > ?')
    .pluck()
    .get(nowMs);
  if (owner !== undefined) {
    throw new Error(`Cannot upgrade the database: another controller is running (${String(owner)})`);
  }
}

function schemaVersion(db: Database): number {
  return db.pragma('user_version', { simple: true }) as number;
}

function migrate(db: Database): void {
  if (schemaVersion(db) > MIGRATIONS.length) {
    throw new Error('This database was created by a newer version of dbpilot. Upgrade dbpilot first.');
  }
  // The version is read again inside the write lock, so two processes cannot both migrate.
  const applyNext = db.transaction((): boolean => {
    const version = schemaVersion(db);
    const sql = MIGRATIONS[version];
    if (sql === undefined) return false;
    assertNoLiveLease(db, Date.now());
    db.exec(sql);
    db.pragma(`user_version = ${version + 1}`);
    return true;
  });
  while (schemaVersion(db) < MIGRATIONS.length && applyNext.immediate());
}
