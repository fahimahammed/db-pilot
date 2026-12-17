import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type Database, openDatabase } from '../database.ts';
import { type ServerRecord, ServerStore } from '../server-store.ts';

let dir: string;
let db: Database;
let servers: ServerStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  db = openDatabase(dir);
  servers = new ServerStore(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const server = (name: string): ServerRecord => ({
  id: `id-${name}`, name, host: '10.0.0.5', port: 22,
  username: 'dbpilot', keyPath: '/keys/lab', keySealed: null, hostKey: 'SHA256:abc', location: '',
});

test('returns a saved server unchanged', () => {
  servers.add(server('db1'));
  expect(servers.getByName('db1')).toEqual(server('db1'));
});
test('lists servers sorted by name', () => {
  for (const name of ['db2', 'db1']) servers.add(server(name));
  expect(servers.list().map((s) => s.name)).toEqual(['db1', 'db2']);
});
test('refuses a duplicate name and keeps the first server', () => {
  servers.add(server('db1'));
  expect(() => servers.add({ ...server('db1'), id: 'other', host: 'x' })).toThrow(/already exists/);
  expect(servers.list()).toEqual([server('db1')]);
});
test('a missing server is an error', () =>
  expect(() => servers.getByName('nope')).toThrow(/not found/));
test('keeps an encrypted key', () => {
  const sealed = { ...server('db1'), keyPath: null, keySealed: Buffer.from([1, 2, 3]) };
  servers.add(sealed);
  expect(servers.getByName('db1')).toEqual(sealed);
});
test.each([
  { keyPath: null, keySealed: null },
  { keyPath: '/keys/lab', keySealed: Buffer.from([1]) },
])('needs exactly one kind of key: %o', (keys) =>
  expect(() => servers.add({ ...server('db1'), ...keys })).toThrow(/CHECK/));

test('the place of a server can be said later', () => {
  servers.add(server('db1'));
  servers.setLocation(servers.getByName('db1').id, 'fra1');
  expect(servers.getByName('db1').location).toBe('fra1');
});
