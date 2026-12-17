import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBucket } from '@dbpilot/backup/testing';
import { activateControllerStorage, ControllerBackup, saveControllerStorage } from '@dbpilot/cluster';
import { AccessStore, AuditStore, KeyRing, openDatabase, readServerKey, sealServerKey, ServerStore, SqliteOperationStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { controllerRestore, type RestoreDeps } from '../controller-restore.ts';

let dir: string;
let bucket: FakeBucket;
let recoveryKey: string;
let output: string[];
let deps: RestoreDeps;
let answers: Record<string, string>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  bucket = new FakeBucket();
  output = [];
  // The old controller, with a user, a server with its key, a lease and one unfinished operation.
  const db = openDatabase(join(dir, 'old'));
  const keys = KeyRing.open(db, join(dir, 'old.key'));
  recoveryKey = keys.createRecoveryKey();
  const access = new AccessStore(db);
  const { id } = access.createUser({ email: 'owner@example.com', role: 'owner' });
  access.createSession(id, 'full', Date.now(), 3_600_000);
  const server = { id: 's1', name: 'db1', host: 'h', port: 22, username: 'dbpilot', hostKey: 'x' };
  new ServerStore(db).add({ ...server, keyPath: null, keySealed: sealServerKey(keys, 's1', 'ssh key') });
  new ServerStore(db).add({ ...server, id: 's2', name: 'db2', keyPath: '/old/key', keySealed: null });
  const operations = new SqliteOperationStore(db);
  operations.acquireLease('old', Date.now(), 30_000);
  const all = { db, keys, now: Date.now, fetch: bucket.fetch };
  saveControllerStorage(all, {
    endpoint: 'https://s3.test', region: 'auto', bucket: 'b', accessKeyId: 'k', secretAccessKey: 'storage-secret', token: null, retentionDays: 30, startMinute: 0,
  });
  await activateControllerStorage(all);
  expect((await new ControllerBackup(all).run()).problem).toBeNull();
  db.close();
  answers = { address: 'https://s3.test', region: '', bucket: 'b', 'key id': 'k', secret: 'storage-secret', recovery: recoveryKey };
  deps = {
    dataDir: join(dir, 'new'), masterKeyFile: join(dir, 'new', 'master.key'), fetch: bucket.fetch,
    ask: async (question) => Object.entries(answers).find(([part]) => question.toLowerCase().includes(part))?.[1] ?? '',
    print: (line) => output.push(line),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('a new computer takes over with the storage and the recovery key', async () => {
  expect([await controllerRestore(deps), output.join('\n')]).toEqual([0, expect.stringContaining('pnpm start')]);
  expect(statSync(join(dir, 'new', 'dbpilot.db')).mode & 0o777).toBe(0o600);
  const db = openDatabase(deps.dataDir);
  const keys = KeyRing.open(db, deps.masterKeyFile);
  expect(readServerKey(new ServerStore(db).getByName('db1'), () => keys)).toBe('ssh key');
  // The old lease must not block the new controller, and old sign-ins end.
  expect(new SqliteOperationStore(db).acquireLease('new', Date.now(), 1000)).toBe(true);
  expect(db.prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0);
  expect(new AuditStore(db).list({ limit: 1 })[0]).toMatchObject({ action: 'controller.restore' });
  expect(output.join('\n')).toContain('db2');
  expect(output.join('\n')).not.toContain('storage-secret');
  db.close();
});

test('an existing database is never replaced', async () => {
  openDatabase(deps.dataDir).close();
  expect(await controllerRestore(deps)).toBe(1);
  expect(output.join()).toContain('already has a database');
});

test.each([
  [{ recovery: '0'.repeat(64) }, 'does not match'], [{ address: 'http://s3.test' }, 'https'], [{ bucket: '' }, 'Enter'],
])('%j changes nothing', async (wrong, reason) => {
  Object.assign(answers, wrong);
  expect(await controllerRestore(deps)).toBe(1);
  expect(output.join()).toContain(reason);
  expect(existsSync(join(dir, 'new', 'dbpilot.db'))).toBe(false);
  expect(existsSync(deps.masterKeyFile)).toBe(false);
});

test('an empty bucket is explained', async () => {
  bucket.objects.clear();
  expect(await controllerRestore(deps)).toBe(1);
  expect(output.join()).toContain('no controller backup');
});
