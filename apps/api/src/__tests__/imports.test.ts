import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { FakeServer } from '@dbpilot/cluster/testing';
import { ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
let dir: string;
let server: FakeServer;
let token: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-import-'));
  mkdirSync(join(dir, 'imports'));
  server = new FakeServer();
  t = await testApp({
    ssh: { scanHostKey: async () => '', openSsh: server.openSsh },
    cluster: {
      connectMongo: server.connectMongo, helperFile: () => FakeServer.HELPER, importsDir: join(dir, 'imports'),
      wait: server.wait, resolve: async () => [], fetch,
    },
  });
  writeFileSync(join(dir, 'key'), 'key', { mode: 0o600 });
  new ServerStore(t.db).add({
    id: 's', name: 'db1', host: '10.0.0.5', port: 22, username: 'dbpilot', keyPath: join(dir, 'key'), keySealed: null, hostKey: 'x',
  });
  ({ token } = t.user('owner'));
  const { body } = await t.call('POST', '/api/clusters', { token, body: { name: 'shop', server: 'db1', address: '10.0.0.5' } });
  await status(body.operationId);
});
afterEach(async () => {
  await t.close();
  rmSync(dir, { recursive: true });
});
const status = async (id: string) => {
  const read = async () => (await t.call('GET', `/api/operations/${id}`, { token })).body;
  await expect.poll(async () => (await read()).status, { interval: 5 }).toMatch(/succeeded|failed|unknown/);
  return read();
};
const start = (file: string) =>
  t.call('POST', '/api/clusters/shop/imports', { token, body: { file, from: 'old', to: 'shop' } });

test('lists ordinary files and imports one', async () => {
  const folder = join(dir, 'imports');
  writeFileSync(join(folder, 'old.archive.gz'), gzipSync('archive'));
  writeFileSync(join(folder, '.hidden'), 'x');
  mkdirSync(join(folder, 'folder'));
  const list = await t.call('GET', '/api/imports', { token });
  expect(list.body).toMatchObject({ folder, files: [{ name: 'old.archive.gz' }] });
  expect(list.body.files).toHaveLength(1);
  const started = await start('old.archive.gz');
  expect(started.status).toBe(202);
  expect(await status(started.body.operationId)).toMatchObject({ status: 'succeeded' });
  expect(server.databases.get('shop')).toHaveLength(1);
});

test.each(['../key', '/etc/passwd', '.hidden', 'a/b'])('refuses the path %s', async (file) =>
  expect((await start(file)).status).toBe(400));

test('a link does not lead out of the folder', async () => {
  symlinkSync(join(dir, 'key'), join(dir, 'imports', 'link'));
  expect((await t.call('GET', '/api/imports', { token })).body.files).toEqual([]);
  expect((await start('link')).status).toBe(404);
});

test('a missing or empty file is refused', async () => {
  writeFileSync(join(dir, 'imports', 'empty'), '');
  expect((await start('nope')).status).toBe(404);
  expect((await start('empty')).status).toBe(404);
});
