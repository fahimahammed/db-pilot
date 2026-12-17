import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type BackupSettings, BackupStore, CONTROLLER } from '../backup-store.ts';
import { type Database, openDatabase } from '../database.ts';

let dir: string;
let db: Database;
let store: BackupStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  db = openDatabase(join(dir, 'state'));
  store = new BackupStore(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});

const SETTINGS: Omit<BackupSettings, 'state' | 'isProtected'> = {
  ownerId: 'c1', kind: 'r2', endpoint: 'https://x', region: 'auto', bucket: 'b1', prefix: 'shop-1', accessKeyId: 'k1',
  secretsSealed: Buffer.from('x'), retentionDays: 7, startMinute: 120,
};

test('saves settings once for each owner, and updates them', () => {
  store.saveSettings(SETTINGS);
  expect(store.settings('c1')).toMatchObject({ ...SETTINGS, state: 'saving', isProtected: false });
  store.setState('c1', 'ready');
  store.setProtected('c1', true);
  store.saveSettings({ ...SETTINGS, accessKeyId: 'k2' });
  expect(store.settings('c1')).toMatchObject({ accessKeyId: 'k2', state: 'saving', isProtected: false });
  expect(store.settings('c2')).toBeUndefined();
});

test('two owners cannot share a bucket or a key', () => {
  store.saveSettings(SETTINGS);
  expect(() => store.saveSettings({ ...SETTINGS, ownerId: CONTROLLER, accessKeyId: 'k2' })).toThrow('its own bucket');
  expect(() => store.saveSettings({ ...SETTINGS, ownerId: CONTROLLER, bucket: 'b2' })).toThrow('its own key');
  store.saveSettings({ ...SETTINGS, ownerId: CONTROLLER, bucket: 'b2', accessKeyId: 'k2' });
  expect(store.allSettings().map((s) => s.ownerId)).toEqual(['c1', CONTROLLER]);
});

test('retention and time change without touching the rest', () => {
  store.saveSettings(SETTINGS);
  store.setState('c1', 'ready');
  store.setSchedule('c1', { retentionDays: 14, startMinute: 30 });
  expect(store.settings('c1')).toMatchObject({ retentionDays: 14, startMinute: 30, state: 'ready' });
});

test('labels and kept backups', () => {
  store.saveBackup({ clusterId: 'c1', name: 'n1', label: 'before upgrade', keep: true, requestedBy: 'me' });
  store.saveBackup({ clusterId: 'c1', name: 'n2', label: '', keep: false, requestedBy: 'dbpilot' });
  expect(store.kept('c1')).toEqual(['n1']);
  store.setKeep('c1', 'n1', false);
  store.setKeep('c1', 'n3', true);
  expect(store.kept('c1')).toEqual(['n3']);
  expect(store.backups('c1').map((b) => [b.name, b.label])).toEqual([['n1', 'before upgrade'], ['n2', ''], ['n3', '']]);
  store.forgetBackups('c1', ['n1']);
  expect(store.backups('c1')).toHaveLength(2);
});

test('restores and the last proof', () => {
  const restore = { sourceId: 'c1', targetId: 'c2', wanted: '2026-12-16T02:00:00Z', isDrill: true, startedAt: 1000 };
  store.startRestore({ id: 'o1', ...restore });
  expect(store.restores('c1')).toMatchObject([{ id: 'o1', finishedAt: null, report: null, isDrill: true }]);
  expect(store.lastProof('c1')).toBeNull();
  store.finishRestore('o1', 61_000, { documents: 3 });
  store.startRestore({ id: 'o2', ...restore, startedAt: 90_000 });
  expect(store.lastProof('c1')).toBe(61_000);
  expect(store.restores('c1').map((r) => r.id)).toEqual(['o2', 'o1']);
  expect(store.restores('c1')[1]?.report).toEqual({ documents: 3 });
});
