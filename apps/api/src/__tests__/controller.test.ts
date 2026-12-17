import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccessStore, AuditStore, openDatabase, SqliteOperationStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type Controller, type ControllerOptions, startController } from '../controller.ts';

let dir: string;
let printed: string[];
let running: Controller[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  printed = [];
  running = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const c of running) await c.stop();
  rmSync(dir, { recursive: true, force: true });
});
const start = async (change: Partial<ControllerOptions> = {}) => {
  const controller = await startController({
    dataDir: join(dir, 'state'), masterKeyFile: join(dir, 'state', 'master.key'), port: 0,
    publicUrl: null, webDir: join(dir, 'web'), helperDir: join(dir, 'helper'), logger: false, print: (line) => printed.push(line), onLeaseLost: () => {},
    ...change,
  });
  running.push(controller);
  return controller;
};
const health = async (c: Controller) => (await fetch(`${c.url}/api/health`)).status;

test('listens only on this computer', async () => {
  const controller = await start();
  expect(controller.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(await health(controller)).toBe(200);
});

test('a second controller names the first one and leaves it alone', async () => {
  const first = await start();
  await expect(start()).rejects.toThrow(new RegExp(`another controller.*pid ${process.pid}`, 'i'));
  expect(await health(first)).toBe(200);
  const db = openDatabase(join(dir, 'state'));
  expect(new SqliteOperationStore(db).leaseHolder(Date.now())).toContain(`pid ${process.pid}`);
  db.close();
});

test('a stopped controller lets the next one start at once', async () => {
  await (await start()).stop();
  expect(await health(await start())).toBe(200);
});

test('a failed start does not keep the lease', async () => {
  const first = await start();
  const port = Number(new URL(first.url).port);
  const other = { dataDir: join(dir, 'other'), masterKeyFile: join(dir, 'other', 'master.key') };
  await expect(start({ ...other, port })).rejects.toThrow(/EADDRINUSE/);
  expect(await health(await start(other))).toBe(200);
});

test('the setup code is shown only until an owner exists, and it works', async () => {
  const first = await start();
  const code = /Setup code: (\S+)/.exec(printed.join('\n'))?.[1];
  const response = await fetch(`${first.url}/api/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupCode: code, email: 'o@example.com', password: 'correct horse battery' }),
  });
  expect(response.status).toBe(200);
  await first.stop();
  printed.length = 0;
  await start();
  expect(printed.join('\n')).not.toContain('Setup code');
  const db = openDatabase(join(dir, 'state'));
  expect(new AccessStore(db).hasUsers()).toBe(true);
  db.close();
});

test('the lease is renewed, and losing it is reported', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const onLeaseLost = vi.fn();
  await start({ onLeaseLost });
  const db = openDatabase(join(dir, 'state'));
  const store = new SqliteOperationStore(db);
  vi.advanceTimersByTime(60_000);
  expect(store.leaseHolder(Date.now())).toBeDefined();
  expect(onLeaseLost).not.toHaveBeenCalled();
  db.exec("UPDATE controller_lease SET owner = 'someone else'");
  vi.advanceTimersByTime(30_000);
  expect(onLeaseLost).toHaveBeenCalledTimes(1);
  db.close();
});

test('a stop waits for a request that is still working', async () => {
  const controller = await start();
  const db = openDatabase(join(dir, 'state'));
  const access = new AccessStore(db);
  const { id } = access.createUser({ email: 'o@example.com', role: 'owner' });
  const { token } = access.createToken({ userId: id, name: 't', role: 'owner' }, Date.now(), 60_000);
  // A port where something listens but never speaks SSH, then hangs up.
  const silent = createServer((socket) => { setTimeout(() => socket.destroy(), 400); });
  await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
  const response = fetch(`${controller.url}/api/servers/scan`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ host: '127.0.0.1', port: (silent.address() as AddressInfo).port }),
  });
  await new Promise((done) => setTimeout(done, 150));
  await controller.stop();
  expect((await response).status).toBe(502);
  expect(new AuditStore(db).list({ limit: 1 })[0]).toMatchObject({ action: 'server.scan', result: 'failed' });
  db.close();
  silent.close();
});

test('says how to build the console when it is missing', async () => {
  const controller = await start();
  expect(printed.join('\n')).toContain('pnpm build');
  await controller.stop();
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web', 'index.html'), 'the page');
  printed.length = 0;
  const built = await start();
  expect(printed.join('\n')).not.toContain('pnpm build');
  expect(await (await fetch(built.url)).text()).toBe('the page');
});
