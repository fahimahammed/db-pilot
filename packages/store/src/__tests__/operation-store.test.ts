import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterBusyError, type NewOperation } from '@dbpilot/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type Database, openDatabase } from '../database.ts';
import { SqliteOperationStore } from '../operation-store.ts';

let dir: string;
let db: Database;
let store: SqliteOperationStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  db = openDatabase(dir);
  store = new SqliteOperationStore(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const newOp = (id: string, clusterId: string): NewOperation => ({
  id, clusterId, type: 'test', requestedBy: 'me', stepKeys: ['a', 'b'],
});

test('steps keep their order', () => {
  store.create(newOp('1', 'c1'));
  expect(store.get('1').steps).toEqual([
    { key: 'a', status: 'pending' }, { key: 'b', status: 'pending' }]);
});
test('a second running operation on the same cluster is refused', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c1'));
  store.setStatus('1', 'running');
  expect(() => store.setStatus('2', 'running')).toThrow(ClusterBusyError);
  expect(store.get('2').status).toBe('planned');
});
test('an unknown operation still blocks the cluster', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c1'));
  store.setStatus('1', 'running'); store.setStatus('1', 'unknown');
  expect(() => store.setStatus('2', 'running')).toThrow(ClusterBusyError);
});
test('other clusters are not blocked', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c2'));
  store.setStatus('1', 'running');
  expect(() => store.setStatus('2', 'running')).not.toThrow();
});
test('refuses a status change that is not allowed', () => {
  store.create(newOp('1', 'c1'));
  expect(() => store.setStatus('1', 'succeeded')).toThrow(/planned.*succeeded/);
});
test('markInterrupted changes only running operations', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c2'));
  store.setStatus('1', 'running');
  expect(store.markInterrupted()).toEqual(['1']);
  expect(store.get('1').status).toBe('unknown');
  expect(store.get('2').status).toBe('planned');
});
test('only one controller holds the lease until it expires', () => {
  expect(store.acquireLease('A', 0, 30_000)).toBe(true);
  expect(store.acquireLease('B', 29_999, 30_000)).toBe(false);
  expect(store.acquireLease('A', 20_000, 30_000)).toBe(true);
  expect(store.acquireLease('B', 49_999, 30_000)).toBe(false);
  expect(store.acquireLease('B', 50_000, 30_000)).toBe(true);
});
test('only the owner can release the lease', () => {
  store.acquireLease('A', 0, 30_000);
  store.releaseLease('B');
  expect(store.acquireLease('B', 1, 30_000)).toBe(false);
  store.releaseLease('A');
  expect(store.acquireLease('B', 1, 30_000)).toBe(true);
});
test('running again clears the old error', () => {
  store.create(newOp('1', 'c1'));
  store.setStatus('1', 'running');
  store.setStatus('1', 'failed', 'disk full');
  expect(store.get('1').error).toBe('disk full');
  store.setStatus('1', 'running');
  expect(store.get('1').error).toBeNull();
});
test('missing operations and steps are errors', () => {
  store.create(newOp('1', 'c1'));
  store.setStatus('1', 'running');
  expect(() => store.get('nope')).toThrow(/not found/);
  expect(() => store.setStatus('nope', 'running')).toThrow(/not found/);
  expect(() => store.setStep('1', 'nope', 'done')).toThrow(/not found/);
});
test('setStep changes only the named step', () => {
  store.create(newOp('1', 'c1'));
  store.setStatus('1', 'running');
  store.setStep('1', 'b', 'done');
  expect(store.get('1').steps.map((s) => s.status)).toEqual(['pending', 'done']);
});
test('starting an operation that is already running is refused as busy', () => {
  store.create(newOp('1', 'c1'));
  store.setStatus('1', 'running');
  expect(() => store.setStatus('1', 'running')).toThrow(ClusterBusyError);
});
test('steps can change only while the operation is running', () => {
  store.create(newOp('1', 'c1'));
  expect(() => store.setStep('1', 'a', 'done')).toThrow(/planned/);
  store.setStatus('1', 'running');
  store.setStep('1', 'a', 'running');
  store.markInterrupted();
  expect(() => store.setStep('1', 'a', 'pending')).toThrow(/unknown/);
  expect(store.get('1').steps[0]?.status).toBe('running');
});
test('leaseHolder names only a live owner', () => {
  expect(store.leaseHolder(0)).toBeUndefined();
  store.acquireLease('A', 0, 30_000);
  expect(store.leaseHolder(29_999)).toBe('A');
  expect(store.leaseHolder(30_000)).toBeUndefined();
});

test('every change of an operation is an event, and events can be searched', () => {
  const store = new SqliteOperationStore(db);
  store.create({ id: 'e1', clusterId: 'c9', type: 'update', requestedBy: 'x', stepKeys: ['install', 'restart'] });
  store.setStatus('e1', 'running');
  store.setStep('e1', 'install', 'running');
  store.setStep('e1', 'install', 'done');
  store.setStatus('e1', 'failed', 'n2 does not answer');
  expect(store.events('e1').map((e) => e.message)).toEqual([
    'Planned', 'Running', 'Step install: running', 'Step install: done', 'Failed: n2 does not answer',
  ]);
  expect(store.searchEvents({ contains: 'N2 DOES', limit: 10 })).toMatchObject([{ operationId: 'e1', type: 'update', clusterId: 'c9', message: 'Failed: n2 does not answer' }]);
  expect(store.searchEvents({ contains: '%', limit: 10 })).toEqual([]);
});
