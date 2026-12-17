import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictError, NotFoundError } from '@dbpilot/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ClusterStore } from '../cluster-store.ts';
import { type Database, openDatabase } from '../database.ts';
import { SqliteOperationStore } from '../operation-store.ts';
import { ServerStore } from '../server-store.ts';

let dir: string;
let db: Database;
let store: ClusterStore;
let operations: SqliteOperationStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-clusters-'));
  db = openDatabase(join(dir, 'state'));
  store = new ClusterStore(db);
  operations = new SqliteOperationStore(db);
  for (const id of ['s1', 's2', 's3']) {
    new ServerStore(db).add({ id, name: id, host: 'h', port: 22, username: 'u', keyPath: '/k', keySealed: null, hostKey: 'x' });
  }
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});

const bytes = Buffer.from('sealed');
const node = (id: string, clusterId: string, serverId: string) => ({
  id, clusterId, serverId, address: '10.0.0.5', publicAddress: '10.0.0.5', hostname: null,
  certificate: 'c', keySealed: bytes, certificateExpiresAt: 5,
});
const add = (id: string, name: string, serverId: string) =>
  store.create(
    { id, name, version: '8', maxConnections: 100, caCertificate: 'ca', caKeySealed: bytes, accountsSealed: bytes },
    [node(`n-${id}`, id, serverId)],
  );
const operation = (id: string, clusterId = 'c1') => ({ id, clusterId, type: 't', requestedBy: 'x', stepKeys: ['a'] });

test('a name and a server are used once, and nothing is half saved', () => {
  add('c1', 'shop', 's1');
  expect(() => add('c2', 'shop', 's2')).toThrow(ConflictError);
  expect(() => add('c2', 'other', 's1')).toThrow(ConflictError);
  expect(store.list().map((c) => c.name)).toEqual(['shop']);
  expect(store.clusterOnServer('s2')).toBeUndefined();
});

test('a deleted name is free again, but its server is not', () => {
  add('c1', 'shop', 's1');
  store.setStatus('c1', 'deleted');
  expect(() => store.getByName('shop')).toThrow(NotFoundError);
  expect(() => add('c2', 'shop', 's1')).toThrow(ConflictError);
  add('c2', 'shop', 's2');
  expect(store.getByName('shop').id).toBe('c2');
});

test('access rules become real only after they were applied', () => {
  add('c1', 'shop', 's1');
  const rule = { clusterId: 'c1', purpose: 'database' as const, note: '', resolvedAt: null };
  store.addRule({ ...rule, id: 'r1', value: '10.0.0.1/32', resolved: ['10.0.0.1/32'] });
  store.addRule({ ...rule, id: 'r2', value: 'app.example.com', resolved: [] });
  expect(() => store.addRule({ ...rule, id: 'r3', value: '10.0.0.1/32', resolved: [] })).toThrow(ConflictError);
  store.rulesApplied('c1');
  store.markRuleDeleting('c1', 'r1');
  expect(store.rules('c1').map((r) => r.state)).toEqual(['deleting', 'ready']);
  store.rulesApplied('c1');
  expect(store.rules('c1').map((r) => r.id)).toEqual(['r2']);
  expect(() => store.markRuleDeleting('other', 'r2')).toThrow(NotFoundError);
});

test('an operation keeps its input, and loses its secret when it succeeds', () => {
  operations.create(operation('o1'), { params: { username: 'app' }, secretSealed: bytes });
  expect(operations.input('o1')).toEqual({ params: { username: 'app' }, secretSealed: bytes });
  operations.setStatus('o1', 'running');
  operations.setStatus('o1', 'failed', 'x');
  expect(operations.input('o1').secretSealed).toEqual(bytes);
  operations.setStatus('o1', 'running');
  operations.setStatus('o1', 'succeeded');
  expect(operations.input('o1').secretSealed).toBeNull();
  expect(operations.get('o1')).toMatchObject({ status: 'succeeded', error: null });
});

test('finds what keeps a cluster busy, and the latest operation', () => {
  operations.create(operation('o1'));
  operations.create(operation('o2', 'c2'));
  expect(operations.unfinished('c1')?.id).toBe('o1');
  operations.setStatus('o1', 'running');
  operations.setStatus('o1', 'failed', 'x');
  expect(operations.unfinished('c1')).toBeUndefined();
  operations.create(operation('o3'));
  expect(operations.latest('c1')?.id).toBe('o3');
  expect(operations.withStatus('planned')).toEqual(['o2', 'o3']);
});

test('members are numbered, and a number or a server is never used again', () => {
  add('c1', 'shop', 's1');
  expect(store.members('c1')).toMatchObject([{ id: 'n-c1', number: 1, state: 'joining' }]);
  store.setNodeState('n-c1', 'member');
  expect(store.addMember(node('n-2', 'c1', 's2')).number).toBe(2);
  store.setNodeState('n-2', 'removed');
  expect(store.members('c1').map((n) => n.number)).toEqual([1]);
  expect(() => store.addMember(node('n-x', 'c1', 's2'))).toThrow(ConflictError);
  expect(store.clusterOnServer('s2')?.name).toBe('shop');
  expect(store.addMember(node('n-3', 'c1', 's3')).number).toBe(3);
  expect(store.member('n-3')).toMatchObject({ state: 'joining', clusterId: 'c1' });
  expect(() => store.member('nope')).toThrow(NotFoundError);
});

test('an election is saved once', () => {
  add('c1', 'shop', 's1');
  const election = { clusterId: 'c1', term: 4, primary: 'n2', at: 100, seenAt: 200 };
  expect(store.saveElection(election)).toBe(true);
  expect(store.saveElection({ ...election, seenAt: 300 })).toBe(false);
  store.saveElection({ ...election, term: 6, primary: 'n1', at: 500 });
  expect(store.elections('c1', 10).map((e) => [e.term, e.primary, e.seenAt])).toEqual([[6, 'n1', 200], [4, 'n2', 200]]);
});

test('a maintenance window is saved, and a database without one has none', () => {
  add('c1', 'shop', 's1');
  expect(store.maintenance('c1')).toBeUndefined();
  const window = { clusterId: 'c1', weekday: 2, hour: 3, auto: true, allowDowntime: false, notBefore: null, lastRunAt: null };
  store.setMaintenance(window);
  store.setMaintenance({ ...window, hour: 4 });
  expect(store.maintenance('c1')).toEqual({ ...window, hour: 4 });
  store.markMaintenanceRun('c1', 123);
  expect(store.maintenance('c1')?.lastRunAt).toBe(123);
});
