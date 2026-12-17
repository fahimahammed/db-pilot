import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { FakeBucket } from '@dbpilot/backup/testing';
import { ConnectionLostError } from '@dbpilot/core';
import { BackupStore, ClusterStore, type Database, KeyRing, openDatabase, ServerStore, SqliteOperationStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ControllerBackup, readSnapshot } from '../controller-backup.ts';
import { planCluster, planRestore } from '../create.ts';
import { Monitor } from '../monitor.ts';
import { activateControllerStorage, checkStorage, type NewStorage, planBackupSetup, saveControllerStorage } from '../storage.ts';
import { FakeServer } from '../testing.ts';
import { type ClusterDeps, planOperation, type StartInput, Worker } from '../worker.ts';
import type { OperationType } from '../operations.ts';

const ACCOUNT = 'a'.repeat(32);
const T0 = Date.UTC(2026, 11, 16, 1, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let dir: string;
let db: Database;
let keys: KeyRing;
let clock: number;
let one: FakeServer;
let two: FakeServer;
let bucket: FakeBucket;
let other: FakeBucket;
let deps: ClusterDeps;
let worker: Worker;
let monitor: Monitor;
let clusters: ClusterStore;
let backups: BackupStore;
let operations: SqliteOperationStore;
let logs: string[];

const storage = (changes: Partial<NewStorage> = {}): NewStorage => ({
  endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', bucket: 'shop-backups', accessKeyId: 'shop-key',
  secretAccessKey: 'shop-storage-secret', token: 'cloudflare-token', retentionDays: 7, startMinute: 120, ...changes,
});

function open() {
  db = openDatabase(join(dir, 'state'));
  keys = KeyRing.open(db, join(dir, 'master.key'));
  clusters = new ClusterStore(db);
  backups = new BackupStore(db);
  operations = new SqliteOperationStore(db);
  deps = { ...deps, db, keys };
  worker = new Worker(deps);
  monitor = new Monitor(deps, worker);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-backup-'));
  writeFileSync(join(dir, 'key'), 'ssh key', { mode: 0o600 });
  clock = T0;
  logs = [];
  bucket = new FakeBucket();
  other = new FakeBucket();
  [one, two] = [new FakeServer(), new FakeServer()];
  for (const server of [one, two]) {
    server.now = () => clock;
    server.storage = bucket;
  }
  for (const b of [bucket, other]) b.now = () => clock;
  const at = (host: string) => (host === 'two' ? two : one);
  deps = {
    db, keys, now: () => clock, importsDir: dir, resolve: async () => ['203.0.113.80'], wait: async () => {},
    fetch: ((url: string | URL, init?: RequestInit) =>
      (String(url).includes('controller') ? other : bucket).fetch(url, init)) as typeof fetch,
    helperFile: () => FakeServer.HELPER,
    openSsh: async (target, key) => {
      const session = await at(target.host).openSsh(target, key);
      return { ...session, forward: async () => ({ port: target.host === 'two' ? 2 : 1, close() {} }) };
    },
    connectMongo: (target) => (target.port === 2 ? two : one).connectMongo(target),
    log: (message) => logs.push(message),
  };
  open();
  for (const name of ['one', 'two']) {
    new ServerStore(db).add({ id: name, name, host: name, port: 22, username: 'dbpilot', keyPath: join(dir, 'key'), keySealed: null, hostKey: 'x' });
  }
});
afterEach(async () => {
  await monitor.stop();
  await worker.stop();
  db.close();
  rmSync(dir, { recursive: true });
});

const work = async (id: string) => {
  worker.wake();
  await expect.poll(() => ['planned', 'running'].includes(operations.get(id).status), { interval: 2, timeout: 5000 }).toBe(false);
  return operations.get(id);
};
const ok = async (id: string) => expect(await work(id)).toMatchObject({ status: 'succeeded', error: null });
const create = async (name = 'shop', serverId = 'one') => {
  const { id, operationId } = planCluster(deps, { name, serverId, address: '10.0.0.5', publicAddress: '10.0.0.5', maxConnections: 1000 }, 'me');
  await ok(operationId);
  return id;
};
const start = (id: string, type: OperationType, input: StartInput = {}) => planOperation(deps, id, type, 'me', () => input);
const setUp = async (id: string, changes: Partial<NewStorage> = {}) =>
  planBackupSetup(deps, id, await checkStorage(deps, storage(changes)), 'me');
const protectedShop = async () => {
  const id = await create();
  await ok(await setUp(id));
  return id;
};
/** The database writes `text`, and a minute later PBM has archived it. */
const write = (server: FakeServer, text: string) => {
  server.databases.set('shop', [{ name: 'orders' }]);
  server.databases.set('shop.orders', [...(server.databases.get('shop.orders') ?? []), { _id: text }]);
  const from = Math.floor(clock / 1000);
  clock += MINUTE;
  server.archive(from, from + 60);
};
const restore = (sourceId: string, wanted: { time: string } | { backup: string }, isDrill = false) =>
  planRestore(deps, {
    name: 'copy', serverId: 'two', address: '10.0.0.5', publicAddress: '10.0.0.5', maxConnections: 1000, sourceId, isDrill, ...wanted,
  }, 'me');
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19);

describe('setup', () => {
  test('protects the storage, makes the first backup and shows a window', async () => {
    const id = await protectedShop();
    expect(one.backupArgs).toMatchObject({ archive: true, storage: { bucket: 'shop-backups', accessKeyId: 'shop-key' } });
    expect(bucket.rules.map((r) => r.prefix)).toEqual([expect.stringMatching(/^shop-.{8}\/2$/), expect.stringMatching(/^shop-.{8}\/pbmPitr\/$/)]);
    expect(backups.settings(id)).toMatchObject({ state: 'ready', isProtected: true, kind: 'r2' });
    expect(one.files.has('/etc/sudoers.d/dbpilot-lab')).toBe(false);
    const view = await monitor.backups.look(id);
    expect(view).toMatchObject({ error: null, ranges: [{ from: T0 / 1000 + 1, to: T0 / 1000 + 60 }], gaps: [] });
    expect(view.backups.map((b) => b.status)).toEqual(['done']);
  });

  test('the token that changes locks never reaches the database server', async () => {
    const seen: string[] = [];
    const original = deps.openSsh;
    deps.openSsh = async (...args) => {
      const session = await original(...args);
      return { ...session, exec: (command, options) => { seen.push(command + String(options.stdin)); return session.exec(command, options); } };
    };
    await protectedShop();
    expect(seen.join()).toContain('shop-storage-secret');
    expect(seen.join()).not.toContain('cloudflare-token');
  });

  test('storage that does not work, or that is the controller, is refused before anything is saved', async () => {
    const id = await create();
    const refused = (changes: Partial<NewStorage>) => expect(setUp(id, changes)).rejects;
    await refused({ endpoint: 'https://127.0.0.1' }).toThrow('control server itself');
    deps.resolve = async () => ['169.254.169.254'];
    await refused({}).toThrow('control server itself');
    deps.resolve = async () => ['203.0.113.80'];
    await refused({ token: null }).toThrow('API token');
    bucket.refuse = (method) => (method === 'DELETE' ? 'AccessDenied' : undefined);
    await refused({}).toThrow('cannot delete');
    expect(backups.settings(id)).toBeUndefined();
    expect(operations.latest(id)?.type).toBe('create');
  });

  test('locks that do not hold stop the setup', async () => {
    const id = await create();
    bucket.ignoresLocks = true;
    const result = await work(await setUp(id));
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('still deletes') });
    expect(one.backupArgs).toBeNull();
  });

  test('another S3 storage works without Object Lock, but is not called protected', async () => {
    const id = await create();
    await ok(await setUp(id, { endpoint: 'https://s3.test', token: null }));
    expect(backups.settings(id)).toMatchObject({ kind: 's3', isProtected: false });
    expect((await monitor.backups.look(id)).problems.join()).toContain('can be deleted');
    bucket.objectLockDays = 8;
    await ok(start(id, 'backup-settings'));
    expect(backups.settings(id)?.isProtected).toBe(true);
  });

  test('new keys replace old ones, but another bucket would hide the old backups', async () => {
    const id = await protectedShop();
    await expect(setUp(id, { bucket: 'elsewhere' })).rejects.toThrow('stay in');
    clock += HOUR;
    await ok(await setUp(id, { accessKeyId: 'new-key' }));
    expect(one.backupArgs?.storage['accessKeyId']).toBe('new-key');
  });

  test('an older helper without full sudo says what to do, and continues afterwards', async () => {
    const id = await create();
    one.files.set('/usr/local/sbin/dbpilot-helper', 'older helper');
    const operation = await setUp(id);
    expect(await work(operation)).toMatchObject({ status: 'failed', error: expect.stringContaining('section B') });
    one.files.set('/etc/sudoers.d/dbpilot-lab', 'full sudo');
    worker.resume(operation);
    await ok(operation);
    expect(one.files.has('/etc/sudoers.d/dbpilot-lab')).toBe(false);
  });

  test('a lost connection at any command is continued', { timeout: 60_000 }, async () => {
    const id = await create();
    let total = 0;
    one.trouble = () => { total++; return undefined; };
    await ok(await setUp(id));
    const commands = total;
    expect(commands).toBeGreaterThan(20);
    for (let at = 0; at < commands; at++) {
      let seen = 0;
      one.trouble = () => {
        if (seen++ !== at) return undefined;
        return () => { throw new ConnectionLostError('cable'); };
      };
      clock += HOUR;
      const operation = await setUp(id);
      for (let round = 0; round < 4 && (await work(operation)).status !== 'succeeded'; round++) {
        if (operations.get(operation).status === 'failed') worker.resume(operation);
        clock += 61_000;
      }
      expect([at, operations.get(operation).error, operations.get(operation).status]).toEqual([at, null, 'succeeded']);
    }
  });
});

describe('backups', () => {
  test('a manual backup has a label, and a kept one is locked for good', async () => {
    const id = await protectedShop();
    clock += HOUR;
    await ok(start(id, 'backup', { params: { label: 'before 2.0', keep: true } }));
    const name = '2026-12-16T02:00:00Z';
    expect(backups.backups(id)).toContainEqual({ clusterId: id, name, label: 'before 2.0', keep: true, requestedBy: 'me' });
    expect(bucket.rules.at(-1)).toMatchObject({ prefix: expect.stringContaining(name), condition: { type: 'Indefinite' } });
    backups.setKeep(id, name, false);
    await ok(start(id, 'backup-settings'));
    expect(bucket.rules).toHaveLength(2);
  });

  test('a backup that PBM reports as done but is not in the storage is a failure', async () => {
    const id = await protectedShop();
    clock += HOUR;
    one.storage = other;
    expect(await work(start(id, 'backup', { params: { label: '', keep: false } })))
      .toMatchObject({ status: 'failed', error: expect.stringContaining('not complete in the storage') });
  });

  test('deleting a database can make a last backup, and keeps all of them', async () => {
    const id = await protectedShop();
    clock += HOUR;
    await ok(start(id, 'delete', { params: { lastBackup: true } }));
    expect(clusters.get(id).status).toBe('deleted');
    expect(one.agent.active).toBe('inactive');
    expect(backups.backups(id).at(-1)).toMatchObject({ keep: true, label: 'Last backup' });
    clock += 60 * DAY;
    await monitor.backups.expireAll();
    expect((await monitor.backups.look(id)).backups).toHaveLength(2);
  });
});

describe('regular work', () => {
  const latest = (id: string) => operations.latest(id);
  const round = async (id: string) => {
    await monitor.measureAll();
    await monitor.backups.lookAll();
    monitor.backups.planDue();
    const operation = latest(id);
    if (operation) await work(operation.id);
  };
  const archiveUntil = (end: number) => {
    const from = Math.floor(clock / 1000);
    clock = end;
    one.archive(from, Math.floor(end / 1000));
  };

  test('makes one backup each day at the chosen time', async () => {
    const id = await protectedShop();
    const first = latest(id)?.id;
    archiveUntil(T0 + 59 * MINUTE);
    await round(id);
    expect(latest(id)?.id).toBe(first);
    archiveUntil(T0 + 61 * MINUTE);
    await round(id);
    expect(latest(id)).toMatchObject({ type: 'backup', requestedBy: 'dbpilot', status: 'succeeded' });
    const second = latest(id)?.id;
    clock += MINUTE;
    await round(id);
    expect(latest(id)?.id).toBe(second);
  });

  test('waits for other work, and starts after it', async () => {
    const id = await protectedShop();
    archiveUntil(T0 + 61 * MINUTE);
    one.trouble = (command) => { if (command === 'helper firewall.apply') throw new ConnectionLostError('cable'); return undefined; };
    const access = start(id, 'access');
    await work(access);
    await round(id);
    expect(latest(id)?.id).toBe(access);
    one.trouble = undefined;
    clock += 61_000;
    await ok(access);
    await round(id);
    expect(latest(id)?.type).toBe('backup');
  });

  test('a failed backup is tried again after an hour, not every minute', async () => {
    const id = await protectedShop();
    archiveUntil(T0 + 61 * MINUTE);
    one.pbmError = 'no space';
    await round(id);
    const failed = latest(id)?.id;
    expect(latest(id)?.status).toBe('failed');
    archiveUntil(clock + 10 * MINUTE);
    await round(id);
    expect(latest(id)?.id).toBe(failed);
    one.pbmError = '';
    archiveUntil(clock + 51 * MINUTE);
    await round(id);
    expect(latest(id)).toMatchObject({ type: 'backup', status: 'succeeded' });
  });

  test('a gap is shown, and a new base backup ends it', async () => {
    const id = await protectedShop();
    clock += 10 * MINUTE;
    archiveUntil(clock + 5 * MINUTE);
    expect((await monitor.backups.look(id)).problems.join()).toContain('cannot be restored');
    await round(id);
    expect(latest(id)?.type).toBe('backup');
    const { gaps, ranges, problems } = await monitor.backups.look(id);
    expect(ranges).toHaveLength(2);
    expect(gaps).toHaveLength(1);
    expect(problems).toEqual([]);
  });

  test('an archive that stands still is reported, and gets a new base backup', async () => {
    const id = await protectedShop();
    clock += 10 * MINUTE;
    await round(id);
    expect(latest(id)?.type).toBe('backup-setup');
    expect(monitor.backups.view(id)?.problems.join()).toContain('cannot be restored');
    clock += 10 * MINUTE;
    await round(id);
    expect(latest(id)?.type).toBe('backup');
  });

  test('a server that does not answer gets no backup operation that would wait forever', async () => {
    const id = await protectedShop();
    clock += DAY;
    one.down = true;
    await round(id);
    expect(latest(id)?.type).toBe('backup-setup');
  });

  test('storage that does not answer leaves the old window, with its age', async () => {
    const id = await protectedShop();
    const before = await monitor.backups.look(id);
    bucket.down = true;
    clock += 5 * MINUTE;
    const now = await monitor.backups.look(id);
    expect(now).toMatchObject({ at: before.at, ranges: before.ranges, error: expect.stringContaining('does not answer') });
    expect(now.problems.join()).toContain('cannot read');
  });

  test('a page does not wait for slow storage', async () => {
    const id = await protectedShop();
    await monitor.backups.look(id);
    clock += 60_000;
    const { fetch } = deps;
    const gate = Promise.withResolvers<void>();
    deps.fetch = (async (url: string, init?: RequestInit) => { await gate.promise; return fetch(url, init); }) as typeof fetch;
    monitor = new Monitor(deps, worker);
    expect(await monitor.backups.fresh(id, 10)).toMatchObject({ at: null, error: null, ranges: [] });
    gate.resolve();
    await expect.poll(() => monitor.backups.view(id)?.ranges.length).toBe(1);
  });

  test('old backups go, a kept one stays, also after the retention was lowered', async () => {
    const id = await protectedShop();
    const first = backups.backups(id)[0]?.name ?? '';
    backups.setKeep(id, first, true);
    await ok(start(id, 'backup-settings'));
    for (let day = 0; day < 12; day++) {
      archiveUntil(clock + DAY);
      await ok(start(id, 'backup', { params: { label: '', keep: false } }));
    }
    backups.setSchedule(id, { retentionDays: 2, startMinute: 0 });
    await ok(start(id, 'backup-settings'));
    await monitor.backups.expireAll();
    const { backups: left, ranges } = await monitor.backups.look(id);
    expect(left).toHaveLength(4);
    expect(left[0]?.name).toBe(first);
    expect(ranges).toHaveLength(1);
    expect(backups.backups(id).map((b) => b.name)).toEqual(left.map((b) => b.name));
  });

  test('a lock that somebody removed is put back and reported', async () => {
    const id = await protectedShop();
    bucket.rules = [];
    await monitor.backups.expireAll();
    expect(bucket.rules).toHaveLength(2);
    expect(logs.join()).toContain('lock');
  });

  test('a running backup does not stop the measurements', async () => {
    const id = await protectedShop();
    const backup = start(id, 'backup', { params: { label: '', keep: false } });
    await monitor.measureAll();
    expect(monitor.health(id).metrics).not.toBeNull();
    await ok(backup);
  });
});

describe('restore', () => {
  /** The gate of phase 2, as far as it can be tested without MongoDB. */
  test('brings back the chosen second, with the old server gone', async () => {
    const id = await protectedShop();
    clock += MINUTE;
    clusters.addUser({ clusterId: id, username: 'app', database: 'shop', role: 'readWrite' });
    await ok(start(id, 'save-user', { params: { username: 'app' }, secret: 'password-of-the-app' }));
    write(one, 'BEFORE');
    await monitor.measureAll();
    const chosen = clock;
    clock += MINUTE;
    write(one, 'AFTER');
    one.down = true;
    const { id: copy, operationId } = restore(id, { time: utc(chosen) }, true);
    await ok(operationId);

    expect(two.databases.get('shop.orders')).toEqual([{ _id: 'BEFORE' }]);
    expect(clusters.get(copy)).toMatchObject({ name: 'copy', status: 'ready' });
    expect(clusters.users(copy)).toMatchObject([{ username: 'app', database: 'shop', role: 'readWrite', state: 'ready' }]);
    expect(backups.restores(id)).toMatchObject([{
      id: operationId, targetId: copy, isDrill: true, finishedAt: clock, report: { collections: 1, documents: 1, users: 1 },
    }]);
    expect(backups.lastProof(id)).toBe(clock);
  });

  test('gives the new database its own passwords and no way to the old storage', async () => {
    const id = await protectedShop();
    const old = new Map([...one.users].map(([name, { password }]) => [name, password]));
    const { id: copy, operationId } = restore(id, { time: utc(T0 + 30_000 + 30_000) });
    await ok(operationId);
    expect(two.users.get('dbpilot-admin')?.password).not.toBe(old.get('dbpilot-admin'));
    expect(two.users.get('dbpilot-monitor')?.password).not.toBe(old.get('dbpilot-monitor'));
    expect(two.users.has('dbpilot-backup')).toBe(false);
    expect(two.databases.get('admin')).toEqual([{ name: 'system.users' }]);
    expect(two.backupArgs).toBeNull();
    expect(backups.settings(copy)).toBeUndefined();
    await monitor.measureAll();
    expect(monitor.health(copy).problem).toBeNull();
  });

  test('one chosen backup can be restored, also of a deleted database', async () => {
    const id = await protectedShop();
    const [{ name } = { name: '' }] = backups.backups(id);
    await ok(start(id, 'delete', { params: { lastBackup: false } }));
    await ok(restore(id, { backup: name }).operationId);
  });

  test('a second outside the window is refused before the new server is changed', async () => {
    const id = await protectedShop();
    clock += HOUR;
    for (const time of [utc(T0), utc(T0 + 5 * MINUTE), utc(T0 + 2 * DAY)]) {
      const { operationId } = restore(id, { time });
      expect(await work(operationId)).toMatchObject({ status: 'failed', error: expect.stringContaining('cannot be restored') });
      expect(two.changes).toEqual([]);
      const target = operations.get(operationId).clusterId;
      await ok(start(target, 'delete', { params: { lastBackup: false } }));
      db.prepare('DELETE FROM nodes WHERE cluster_id = ?').run(target);
    }
  });

  test('changes after the chosen second mean that the restore is wrong', async () => {
    const id = await protectedShop();
    clock += 30_000;
    await monitor.measureAll();
    one.archive(Math.floor(T0 / 1000) + 30, Math.floor(T0 / 1000) + 40);
    const result = await work(restore(id, { time: utc(T0 + 40_000) }).operationId);
    expect(result.status).toBe('succeeded');
    two.databases.set('dbpilot.markers', [{ _id: 'clock', at: new Date(T0 + 50_000) }]);
    db.prepare("UPDATE operation_steps SET status = 'pending' WHERE operation_id = ? AND key = 'check-data'").run(result.id);
    db.prepare("UPDATE operations SET status = 'failed' WHERE id = ?").run(result.id);
    worker.resume(result.id);
    expect(await work(result.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('after the chosen time') });
  });

  test('a failed restore says what PBM said, and is no proof', async () => {
    const id = await protectedShop();
    two.pbmError = 'the restore failed, and this server has no usable data now';
    expect(await work(restore(id, { time: utc(T0 + MINUTE) }).operationId))
      .toMatchObject({ status: 'failed', error: expect.stringContaining('no usable data') });
    expect(backups.lastProof(id)).toBeNull();
  });

  test('a lost connection at any command is continued', { timeout: 120_000 }, async () => {
    const id = await protectedShop();
    const chosen = { time: utc(T0 + MINUTE) };
    let total = 0;
    two.trouble = () => { total++; return undefined; };
    let last = restore(id, chosen);
    await ok(last.operationId);
    const commands = total;
    expect(commands).toBeGreaterThan(20);
    for (let at = 0; at < commands; at++) {
      db.prepare('DELETE FROM nodes WHERE cluster_id = ?').run(last.id);
      clusters.setStatus(last.id, 'deleted');
      two = new FakeServer();
      Object.assign(two, { now: () => clock, storage: bucket });
      let seen = 0;
      let where = '';
      two.trouble = (command) => {
        if (seen++ !== at) return undefined;
        where = command;
        return () => { throw new ConnectionLostError('cable'); };
      };
      last = restore(id, chosen);
      for (let round = 0; round < 5 && (await work(last.operationId)).status !== 'succeeded'; round++) {
        if (operations.get(last.operationId).status === 'failed') worker.resume(last.operationId);
        await two.wait(MINUTE);
        clock += 61_000;
      }
      const { status, error } = operations.get(last.operationId);
      expect([where, error, status]).toEqual([where, null, 'succeeded']);
      expect([where, two.changes.filter((c) => c === 'backup.restore').length]).toEqual([where, 1]);
    }
  });
});

describe('controller backup', () => {
  const settings = () => storage({ endpoint: 'https://controller.test', bucket: 'controller', accessKeyId: 'controller-key', token: null });
  const useStorage = async (changes: Partial<NewStorage> = {}) => {
    saveControllerStorage(deps, await checkStorage(deps, { ...settings(), ...changes }));
    await activateControllerStorage(deps);
  };

  test('needs a recovery key, then runs after every operation and can be opened without this controller', async () => {
    const backup = new ControllerBackup(deps);
    await useStorage();
    expect(await backup.run()).toMatchObject({ problem: expect.stringContaining('recovery key') });
    const recoveryKey = keys.createRecoveryKey();
    worker.onFinished = () => void backup.run();
    const id = await create();
    await expect.poll(() => backup.state().lastAt).toBe(clock);
    const files = [...other.objects.keys()].filter((k) => k.endsWith('.dbpilot'));
    expect(files.length).toBeGreaterThan(0);
    expect(String(other.objects.get(files.at(-1) ?? ''))).not.toContain('shop');

    const { data, at } = await readSnapshot(settings(), recoveryKey, deps.fetch);
    expect(at).toBe('2026-12-16T01:00:00.000Z');
    const target = join(dir, 'new');
    const copy = openDatabase(target);
    copy.close();
    writeFileSync(join(target, 'dbpilot.db'), data);
    const restored = openDatabase(target);
    expect(new ClusterStore(restored).get(id).name).toBe('shop');
    expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
    restored.close();
    expect(() => gunzipSync(other.objects.get(files[0] ?? '') ?? '')).toThrow();
  });

  test('many requests at once make few uploads', async () => {
    keys.createRecoveryKey();
    await useStorage();
    const backup = new ControllerBackup(deps);
    other.requests = [];
    await Promise.all(Array.from({ length: 20 }, () => backup.run()));
    expect(other.requests.filter((r) => r.startsWith('PUT')).length).toBeLessThanOrEqual(2);
  });

  test('old copies go, the newest never', async () => {
    keys.createRecoveryKey();
    await useStorage({ retentionDays: 30 });
    const backup = new ControllerBackup(deps);
    await backup.run();
    clock += 20 * DAY;
    await backup.run();
    clock += 20 * DAY;
    await backup.run();
    expect([...other.objects.keys()].filter((k) => k.endsWith('.dbpilot'))).toHaveLength(2);
  });

  test('storage trouble is shown, and the next success ends it', async () => {
    keys.createRecoveryKey();
    await useStorage();
    const backup = new ControllerBackup(deps);
    other.down = true;
    expect((await backup.run()).problem).toContain('does not answer');
    other.down = false;
    expect((await backup.run()).problem).toBeNull();
  });
});
