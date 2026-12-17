import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ClusterStore } from '../cluster-store.ts';
import { assertNoLiveLease, openDatabase } from '../database.ts';
import { MIGRATIONS } from '../migrations.ts';
import { ServerStore } from '../server-store.ts';

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  dir = join(root, 'state');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('uses safe settings', () => {
  const db = openDatabase(dir);
  expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
});

test('folder and file are private', () => {
  openDatabase(dir);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const name of ['dbpilot.db', 'dbpilot.db-wal', 'dbpilot.db-shm']) {
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  }
});

test('opening twice keeps data and does not repeat migrations', () => {
  const first = openDatabase(dir);
  first.prepare("INSERT INTO controller_lease VALUES (1, 'A', 5)").run();
  first.close();
  const second = openDatabase(dir);
  expect(second.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
  expect(second.prepare('SELECT owner FROM controller_lease').pluck().get()).toBe('A');
});

test('refuses a database from a newer dbpilot', () => {
  const db = openDatabase(dir);
  db.pragma('user_version = 999');
  db.close();
  expect(() => openDatabase(dir)).toThrow(/newer version/);
});

test('does not migrate under a running controller', () => {
  const db = openDatabase(dir);
  db.prepare("INSERT INTO controller_lease VALUES (1, 'A', ?)").run(Date.now() + 60_000);
  db.pragma('user_version = 0');
  expect(() => openDatabase(dir)).toThrow(/another controller is running/);
  expect(db.pragma('user_version', { simple: true })).toBe(0);
});

test('an expired lease does not block migrations', () => {
  const db = openDatabase(dir);
  db.prepare("INSERT INTO controller_lease VALUES (1, 'A', 1000)").run();
  expect(() => assertNoLiveLease(db, 999)).toThrow(/another controller is running/);
  expect(() => assertNoLiveLease(db, 1000)).not.toThrow();
});

test('refuses a folder that other users can open, and leaves it unchanged', () => {
  mkdirSync(dir);
  expect(() => openDatabase(dir)).toThrow(/chmod 700/);
  expect(statSync(dir).mode & 0o777).toBe(0o755);
});

test('upgrading a version 1 database keeps its servers', () => {
  mkdirSync(dir, { mode: 0o700 });
  const old = new BetterSqlite3(join(dir, 'dbpilot.db'));
  old.exec(MIGRATIONS[0] ?? '');
  old.pragma('user_version = 1');
  old.exec("INSERT INTO servers VALUES ('1','db1','10.0.0.5',22,'dbpilot','/keys/lab','SHA256:abc','now')");
  old.close();
  expect(new ServerStore(openDatabase(dir)).list()).toEqual([{
    id: '1', name: 'db1', host: '10.0.0.5', port: 22, username: 'dbpilot',
    keyPath: '/keys/lab', keySealed: null, hostKey: 'SHA256:abc', location: '',
  }]);
});

test('upgrading from one server for each database keeps it as member 1', () => {
  mkdirSync(dir, { mode: 0o700 });
  const old = new BetterSqlite3(join(dir, 'dbpilot.db'));
  for (const migration of MIGRATIONS.slice(0, 4)) old.exec(migration);
  old.pragma('user_version = 4');
  for (const [id, status] of [['a', 'ready'], ['b', 'creating']]) {
    old.exec(`INSERT INTO servers VALUES ('s${id}','db${id}','h',22,'u','/k',NULL,'x','now');
      INSERT INTO clusters VALUES ('${id}','${id}','${status}','8',100,NULL,'ca',x'00',x'00','now');
      INSERT INTO nodes VALUES ('n${id}','${id}','s${id}','10.0.0.5','10.0.0.5',NULL,'c',x'00',5)`);
  }
  old.close();
  const clusters = new ClusterStore(openDatabase(dir));
  expect(clusters.members('a')).toMatchObject([{ id: 'na', number: 1, state: 'member' }]);
  // Its creation goes on and must still find work to do.
  expect(clusters.members('b')).toMatchObject([{ number: 1, state: 'joining' }]);
});

test('audit records cannot be changed or deleted', () => {
  const db = openDatabase(dir);
  db.exec("INSERT INTO audit_events (at, actor, action, result) VALUES ('now', 'a', 'x', 'ok')");
  expect(() => db.exec("UPDATE audit_events SET actor = 'b'")).toThrow(/audit/);
  expect(() => db.exec('DELETE FROM audit_events')).toThrow(/audit/);
});

test('several processes can open a new data folder at once', { timeout: 60_000 }, async () => {
  const code = `import(${JSON.stringify(new URL('../database.ts', import.meta.url).href)})
    .then((m) => {
      while (Date.now() < Number(process.argv[2])); // all processes start at the same moment
      m.openDatabase(process.argv[1]).close();
    })`;
  for (let round = 0; round < 5; round++) {
    const target = join(root, `round${round}`);
    const start = String(Date.now() + 700);
    const run = () => promisify(execFile)(process.execPath, ['-e', code, target, start]);
    await Promise.all(Array.from({ length: 6 }, run));
  }
});
