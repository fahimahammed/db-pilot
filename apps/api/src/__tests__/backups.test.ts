import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeBucket } from '@dbpilot/backup/testing';
import { FakeServer } from '@dbpilot/cluster/testing';
import { ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
let one: FakeServer;
let two: FakeServer;
let bucket: FakeBucket;
let token: string;

const STORAGE = {
  endpoint: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`, region: 'auto', bucket: 'shop-backups',
  accessKeyId: 'shop-key', secretAccessKey: 'shop-storage-secret', token: 'cloudflare-token-for-locks',
};

beforeEach(async () => {
  [one, two, bucket] = [new FakeServer(), new FakeServer(), new FakeBucket()];
  const at = (port: number) => (port === 2 ? two : one);
  t = await testApp({
    ssh: {
      scanHostKey: async () => '',
      openSsh: async (target, key) => {
        const server = at(target.host === 'two' ? 2 : 1);
        return { ...(await server.openSsh(target, key)), forward: async () => ({ port: target.host === 'two' ? 2 : 1, close() {} }) };
      },
    },
    cluster: {
      connectMongo: (target) => at(target.port).connectMongo(target), helperFile: () => FakeServer.HELPER, importsDir: '',
      wait: async () => {}, resolve: async () => ['203.0.113.80'], fetch: bucket.fetch,
    },
  });
  for (const server of [one, two]) Object.assign(server, { storage: bucket, now: () => t.clock.now });
  bucket.now = () => t.clock.now;
  writeFileSync(join(t.dir, 'key'), 'key', { mode: 0o600 });
  for (const name of ['one', 'two']) {
    new ServerStore(t.db).add({ id: name, name, host: name, port: 22, username: 'dbpilot', keyPath: join(t.dir, 'key'), keySealed: null, hostKey: 'x' });
  }
  ({ token } = t.user('owner'));
  await finished(await call('POST', '/api/clusters', { name: 'shop', server: 'one', address: '10.0.0.5' }));
});
afterEach(() => t.close());

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) => t.call(method, url, { token, body });
const finished = async (response: { status: number; text: string; body: { operationId: string } }) => {
  expect([response.status, response.text]).toEqual([202, expect.any(String)]);
  const read = async () => (await call('GET', `/api/operations/${response.body.operationId}`)).body;
  await expect.poll(async () => (await read()).status, { interval: 5 }).not.toMatch(/planned|running/);
  expect(await read()).toMatchObject({ status: 'succeeded', error: null });
};
const setUp = async (changes = {}) => finished(await call('POST', '/api/clusters/shop/backups/setup', { ...STORAGE, ...changes }));
const shopId = async (): Promise<string> => (await call('GET', '/api/clusters/shop')).body.id;
const details = async () => (await call('GET', `/api/backups/${await shopId()}`)).body;
const TARGET = { name: 'copy', server: 'two', address: '10.0.0.5' };
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000', '');

describe('backups of a database', () => {
  test('are off at first, then show the real window', async () => {
    expect((await call('GET', '/api/backups')).body).toEqual({ databases: [] });
    expect((await call('GET', '/api/clusters/shop')).body.backups).toBeNull();
    await setUp();
    const body = await details();
    const now = t.clock.now / 1000;
    expect(body).toMatchObject({
      name: 'shop', isDeleted: false, state: 'ready', isProtected: true, retentionDays: 7, startMinute: 120, lastProof: null,
      bucket: 'shop-backups', ranges: [{ from: now + 1, to: now + 60 }], gaps: [], problems: [], restores: [],
      backups: [{ name: iso(now), status: 'done', label: '', keep: false }],
    });
    expect((await call('GET', '/api/backups')).body.databases).toMatchObject([{ name: 'shop', to: now + 60 }]);
    expect((await call('GET', '/api/clusters/shop')).body.backups).toEqual({ state: 'ready', to: now + 60, problem: null });
  });

  test('never show a key', async () => {
    await setUp();
    const texts = [await details(), (await call('GET', '/api/backups')).body, (await call('GET', '/api/clusters/shop')).body, t.audit.list({ limit: 50 })];
    for (const secret of [STORAGE.secretAccessKey, STORAGE.token, STORAGE.accessKeyId]) {
      expect(JSON.stringify(texts)).not.toContain(secret);
      expect(t.logs.join()).not.toContain(secret);
    }
  });

  test('storage that does not work is refused with a reason', async () => {
    bucket.refuse = (method) => (method === 'PUT' ? 'AccessDenied' : undefined);
    expect(await call('POST', '/api/clusters/shop/backups/setup', STORAGE))
      .toMatchObject({ status: 422, body: { error: 'storage_failed', message: expect.stringContaining('cannot write') } });
    for (const bad of [{ endpoint: 'http://x.test' }, { bucket: 'A/b' }, { retentionDays: 0 }, { extra: 1 }, { region: 'a b' }]) {
      expect((await call('POST', '/api/clusters/shop/backups/setup', { ...STORAGE, ...bad })).status).toBeGreaterThanOrEqual(400);
    }
    expect((await call('GET', '/api/backups')).body.databases).toEqual([]);
  });

  test('manual, kept and scheduled', async () => {
    expect((await call('POST', '/api/clusters/shop/backups', {})).status).toBe(409);
    await setUp();
    t.clock.now += 3_000_000;
    await finished(await call('POST', '/api/clusters/shop/backups', { label: 'before 2.0' }));
    const name = iso(t.clock.now / 1000);
    expect((await details()).backups[0]).toMatchObject({ name, label: 'before 2.0', requestedBy: 'owner@example.com' });
    await finished(await call('PATCH', `/api/clusters/shop/backups/${name}`, { keep: true }));
    expect((await details()).backups[0]).toMatchObject({ name, keep: true });
    expect((await call('PATCH', '/api/clusters/shop/backups/2020-01-01T00:00:00Z', { keep: true })).status).toBe(404);
    await finished(await call('PATCH', '/api/clusters/shop/backups', { retentionDays: 14, startMinute: 30 }));
    expect(await details()).toMatchObject({ retentionDays: 14, startMinute: 30 });
    expect(bucket.rules[0]?.condition.maxAgeSeconds).toBe(15 * 86_400);
  });
});

describe('restore', () => {
  test('makes a new database, and shows the proof', async () => {
    await setUp();
    const id = await shopId();
    const time = iso(t.clock.now / 1000 + 60);
    await finished(await call('POST', `/api/backups/${id}/restore`, { ...TARGET, time, isDrill: true }));
    expect(await details()).toMatchObject({
      lastProof: t.clock.now, restores: [{ target: 'copy', isDrill: true, wanted: time.slice(0, -1), seconds: 0, report: { documents: 0 } }],
    });
    expect((await call('GET', '/api/clusters/copy')).body).toMatchObject({ status: 'ready', backups: null });
  });

  test('works for a deleted database', async () => {
    await setUp();
    const id = await shopId();
    t.clock.now += 3_000_000;
    await finished(await call('DELETE', '/api/clusters/shop', { confirm: 'shop', lastBackup: true }));
    const { body } = await call('GET', `/api/backups/${id}`);
    expect(body).toMatchObject({ isDeleted: true, backups: [{ label: 'Last backup', keep: true }, {}] });
    await finished(await call('POST', `/api/backups/${id}/restore`, { ...TARGET, name: 'shop', backup: body.backups[0].name }));
  });

  test('refuses what cannot work before anything starts', async () => {
    await setUp();
    const id = await shopId();
    const ask = async (changes: object) => (await call('POST', `/api/backups/${id}/restore`, { ...TARGET, ...changes })).status;
    expect(await ask({ time: iso(t.clock.now / 1000 + 3600) })).toBe(422);
    expect(await ask({ backup: '2020-01-01T00:00:00Z' })).toBe(422);
    expect(await ask({})).toBe(400);
    expect(await ask({ time: iso(t.clock.now / 1000 + 10), backup: iso(t.clock.now / 1000) })).toBe(400);
    expect(await ask({ time: '2026-12-16 10:00' })).toBe(400);
    expect(await ask({ time: iso(t.clock.now / 1000 + 10), server: 'one' })).toBe(409);
    expect(two.changes).toEqual([]);
  });

  test('a last backup needs a storage and a server', async () => {
    expect((await call('DELETE', '/api/clusters/shop', { confirm: 'shop', lastBackup: true })).status).toBe(409);
    await setUp();
    expect((await call('DELETE', '/api/clusters/shop', { confirm: 'shop', lastBackup: true, serverIsGone: true })).status).toBe(400);
  });
});

describe('backup of the controller', () => {
  const CONTROLLER = { ...STORAGE, bucket: 'controller-backups', accessKeyId: 'controller-key' };
  const asOwner = async (method: 'GET' | 'POST', url: string, body?: object) => t.call(method, url, { cookie, body });
  let cookie: string;
  beforeEach(() => { ({ cookie } = t.user('owner', 'second@example.com')); });

  test('needs a recovery key, then saves at once', async () => {
    expect((await call('GET', '/api/controller-backup')).body).toMatchObject({ bucket: null, hasRecoveryKey: false, lastAt: null });
    expect((await asOwner('POST', '/api/controller-backup', CONTROLLER)).status).toBe(409);
    await asOwner('POST', '/api/recovery-key', {});
    expect((await asOwner('POST', '/api/controller-backup', CONTROLLER)).status).toBe(200);
    expect((await call('GET', '/api/controller-backup')).body).toMatchObject({
      bucket: 'controller-backups', isProtected: true, lastAt: t.clock.now, problem: null,
      // This key is a file on this computer, so it is not in the backup.
      serversWithKeyFiles: ['one', 'two'],
    });
    t.clock.now += 1000;
    expect((await call('POST', '/api/controller-backup/run')).body).toMatchObject({ lastAt: t.clock.now });
  });

  test('cannot share the bucket or key of a database', async () => {
    await setUp();
    await asOwner('POST', '/api/recovery-key', {});
    expect((await asOwner('POST', '/api/controller-backup', { ...CONTROLLER, bucket: STORAGE.bucket })).status).toBe(409);
    expect((await asOwner('POST', '/api/controller-backup', { ...CONTROLLER, accessKeyId: STORAGE.accessKeyId })).status).toBe(409);
  });
});
