import { chmodSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { MIGRATIONS } from './migrations.ts';

export type Database = BetterSqlite3.Database;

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
    useWal(db);
    db.pragma('foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** SQLite ignores busy_timeout when two processes switch a new file to WAL together. */
function useWal(db: Database): void {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      const busy = error instanceof BetterSqlite3.SqliteError && error.code.startsWith('SQLITE_BUSY');
      if (!busy || Date.now() > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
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
