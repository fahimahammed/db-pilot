import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { assertNoLiveLease, openDatabase } from './database.ts';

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
  expect(second.pragma('user_version', { simple: true })).toBe(1);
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
