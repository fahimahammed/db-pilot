import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MONGODB_VERSIONS } from '@dbpilot/cluster';
import { FakeServer } from '@dbpilot/cluster/testing';
import { AlertStore, ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
let server: FakeServer;
let token: string;
let mails: { subject: string; text: string }[];
let mailError: Error | null;
let pinged: string[];
const NEW = '8.0.41-18';
beforeEach(async () => {
  server = new FakeServer();
  mails = [];
  mailError = null;
  pinged = [];
  t = await testApp({
    ssh: { scanHostKey: async () => '', openSsh: server.openSsh },
    cluster: {
      connectMongo: server.connectMongo, helperFile: () => FakeServer.HELPER, importsDir: '', wait: server.wait,
      resolve: async (name) => (name === 'hc-ping.com' ? ['203.0.113.20'] : name === 'inside.example.com' ? ['10.0.0.9'] : []),
      fetch: (async (url: string) => {
        pinged.push(String(url));
        return Response.json({ success: true, result: [] });
      }) as typeof fetch,
      sendMail: async (_settings, message) => {
        if (mailError) throw mailError;
        mails.push(message);
      },
    },
  });
  writeFileSync(join(t.dir, 'key'), 'key', { mode: 0o600 });
  new ServerStore(t.db).add({ id: 's1', name: 'db1', host: '10.0.0.5', port: 22, username: 'dbpilot', keyPath: join(t.dir, 'key'), keySealed: null, hostKey: 'x' });
  ({ token } = t.user('owner'));
});
afterEach(async () => {
  await t.close();
  const at = MONGODB_VERSIONS.indexOf(NEW);
  if (at >= 0) MONGODB_VERSIONS.splice(at, 1);
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: object, as = token) => t.call(method, url, { token: as, body });
const finished = async (response: { status: number; text: string; body: { operationId: string } }, status = 'succeeded') => {
  expect([response.status, response.text]).toEqual([202, expect.any(String)]);
  const read = async () => (await call('GET', `/api/operations/${response.body.operationId}`)).body;
  await expect.poll(async () => (await read()).status, { interval: 5 }).not.toMatch(/planned|running/);
  expect(await read()).toMatchObject({ status });
  return read();
};
const create = () => call('POST', '/api/clusters', { name: 'shop', server: 'db1', address: '10.0.0.5' }).then((r) => finished(r));
const MAIL = {
  host: 'smtp.example.com', port: 587, security: 'starttls', username: 'dbpilot', password: 'smtp-password-123',
  sender: 'dbpilot@example.com', recipients: ['ops@example.com'],
};

describe('alerts', () => {
  test('mail settings never show the password, and a test message is sent', async () => {
    const saved = await call('PUT', '/api/alerts/mail', MAIL);
    expect(saved).toMatchObject({ status: 200, body: { host: 'smtp.example.com', hasPassword: true, error: null } });
    expect(saved.text).not.toContain('smtp-password-123');
    // Saving again without a password keeps it.
    await call('PUT', '/api/alerts/mail', { ...MAIL, password: '' });
    expect((await call('GET', '/api/alerts')).body.mail).toMatchObject({ hasPassword: true });
    expect((await call('POST', '/api/alerts/mail/test')).status).toBe(200);
    expect(mails).toEqual([expect.objectContaining({ subject: 'dbpilot: test message' })]);
    mailError = new Error('535 rejected smtp-password-123');
    expect(await call('POST', '/api/alerts/mail/test')).toMatchObject({ status: 422, body: { message: '535 rejected [hidden]' } });
    expect(JSON.stringify(t.audit.list({ limit: 20 }))).not.toContain('smtp-password-123');
  });

  test('the saved password is never sent to another mail server', async () => {
    await call('PUT', '/api/alerts/mail', MAIL);
    expect(await call('PUT', '/api/alerts/mail', { ...MAIL, host: 'smtp.other.example', password: '' })).toMatchObject({
      status: 422, body: { message: 'Enter the password again for a new mail server or user' },
    });
    expect(await call('PUT', '/api/alerts/mail', { ...MAIL, username: 'someone', password: '' })).toMatchObject({ status: 422 });
    expect((await call('PUT', '/api/alerts/mail', { ...MAIL, host: 'smtp.other.example' })).status).toBe(200);
  });

  test.each([
    [{ host: 'localhost' }], [{ host: '127.0.0.1' }], [{ host: '169.254.169.254' }], [{ recipients: [] }], [{ sender: 'nope' }],
    [{ host: 'a b' }], [{ extra: 1 }],
  ])('mail settings %o are refused', async (change) => {
    expect((await call('PUT', '/api/alerts/mail', { ...MAIL, ...change })).status).toBe(400);
  });

  test('the heartbeat goes out at once, shows only its host, and stays outside', async () => {
    const url = 'https://hc-ping.com/0d1e-secret';
    expect(await call('PUT', '/api/alerts/heartbeat', { url })).toMatchObject({ status: 200, body: { host: 'hc-ping.com' } });
    expect(pinged).toEqual([url]);
    const { body } = await call('GET', '/api/alerts');
    expect(body.heartbeat).toMatchObject({ host: 'hc-ping.com', lastAt: expect.any(Number), error: null });
    expect(JSON.stringify(body)).not.toContain('secret');
    expect((await call('PUT', '/api/alerts/heartbeat', { url: 'https://inside.example.com/x' })).status).toBe(422);
    expect((await call('PUT', '/api/alerts/heartbeat', { url: 'http://hc-ping.com/x' })).status).toBe(422);
    expect((await call('DELETE', '/api/alerts/heartbeat')).status).toBe(204);
    expect((await call('GET', '/api/alerts')).body.heartbeat.host).toBeNull();
  });

  test('open problems and recent events are listed for everyone', async () => {
    new AlertStore(t.db).sync(1, [{ key: 'k', clusterId: null, kind: 'problem', text: 'shop: n2 does not answer.' }]);
    const { body } = await call('GET', '/api/alerts', undefined, t.user('viewer').token);
    expect(body.open).toMatchObject([{ text: 'shop: n2 does not answer.', closedAt: null }]);
  });
});

describe('logs and events', () => {
  test('an operator reads the log of one server, and passwords that dbpilot knows are hidden', async () => {
    await create();
    const { monitor } = JSON.parse(t.keys.unseal(t.db.prepare('SELECT accounts_sealed FROM clusters').pluck().get() as Buffer, `cluster:${String(t.db.prepare('SELECT id FROM clusters').pluck().get())}:accounts`)) as { monitor: string };
    server.logLines = ['10:00 I REPL Election succeeded', `10:01 I ACCESS failed for ${monitor}`, '10:02 I NETWORK connection accepted'];
    const read = (query: string, as = token) => call('GET', `/api/clusters/shop/logs?member=n1&service=mongod${query}`, undefined, as);
    expect((await read('&contains=election')).body).toEqual({ lines: ['10:00 I REPL Election succeeded'], truncated: false });
    expect((await read('&contains=access')).body.lines).toEqual(['10:01 I ACCESS failed for [hidden]']);
    expect((await read('&lines=1')).body).toEqual({ lines: ['10:02 I NETWORK connection accepted'], truncated: true });
    expect((await read('', t.user('viewer').token)).status).toBe(403);
    expect((await call('GET', '/api/clusters/shop/logs?member=n7&service=mongod')).status).toBe(404);
    expect((await call('GET', '/api/clusters/shop/logs?member=n1&service=sshd')).status).toBe(400);
  });

  test('every step of an operation can be followed and searched', async () => {
    const { id } = await create();
    const { events } = (await call('GET', `/api/operations/${id}/events`)).body;
    expect(events[0]).toMatchObject({ message: 'Planned' });
    expect(events.at(-1)).toMatchObject({ message: 'Succeeded' });
    const found = (await call('GET', '/api/events?contains=install-mongodb&cluster=shop')).body.events;
    expect(found[0]).toMatchObject({ operationId: id, type: 'create', cluster: 'shop', message: 'Step install-mongodb: done' });
  });
});

describe('updates', () => {
  test('a window is saved; only an owner allows downtime', async () => {
    await create();
    const window = { weekday: 3, hour: 2, auto: true };
    expect((await call('PUT', '/api/clusters/shop/maintenance', window)).status).toBe(200);
    expect((await call('GET', '/api/clusters/shop')).body.maintenance).toMatchObject({ ...window, allowDowntime: false, notBefore: null });
    const operator = t.user('operator').token;
    expect((await call('PUT', '/api/clusters/shop/maintenance', { ...window, allowDowntime: true }, operator)).status).toBe(403);
    expect((await call('PUT', '/api/clusters/shop/maintenance', { ...window, allowDowntime: true })).status).toBe(200);
    // Once allowed, an operator may change the hour.
    expect((await call('PUT', '/api/clusters/shop/maintenance', { ...window, hour: 4, allowDowntime: true }, operator)).status).toBe(200);
    expect((await call('PUT', '/api/clusters/shop/maintenance', { ...window, hour: 24 })).status).toBe(400);
  });

  test('one server is updated only with a confirmation, and only to a newer tested version', async () => {
    await create();
    expect((await call('GET', '/api/clusters/shop')).body.updateAvailable).toBeNull();
    MONGODB_VERSIONS.push(NEW);
    expect((await call('GET', '/api/clusters/shop')).body.updateAvailable).toBe(NEW);
    expect((await call('POST', '/api/clusters/shop/update', { version: NEW })).status).toBe(422);
    expect((await call('POST', '/api/clusters/shop/update', { version: '9.9.9-9', acceptDowntime: true })).status).toBe(409);
    await finished(await call('POST', '/api/clusters/shop/update', { version: NEW, acceptDowntime: true }));
    expect(server.running).toBe(NEW);
    expect((await call('GET', '/api/clusters/shop')).body).toMatchObject({ version: NEW, updateAvailable: null });
  });
});

describe('updates of dbpilot itself', () => {
  test('an owner asks for a version; the root updater reads the request, and its result is shown', async () => {
    const { mkdirSync, readFileSync, existsSync } = await import('node:fs');
    const folder = mkdtempSync(join(tmpdir(), 'update-'));
    const requestFile = join(folder, 'update', 'request.json');
    const resultFile = join(folder, 'result.json');
    await t.close();
    t = await testApp({ version: '1.2.0', update: { requestFile, resultFile } });
    let cookie: string;
    ({ token, cookie } = t.user('owner'));
    const post = (version: string) => t.call('POST', '/api/controller/update', { cookie, body: { version } });
    expect((await call('GET', '/api/controller')).body).toEqual({ version: '1.2.0', requested: null, result: null });
    expect((await post('1.1.0')).status).toBe(422);
    expect((await post('../x')).status).toBe(400);
    mkdirSync(join(folder, 'update'), { recursive: true });
    expect((await post('1.3.0')).status).toBe(202);
    expect(JSON.parse(readFileSync(requestFile, 'utf8'))).toEqual({ version: '1.3.0', by: expect.stringContaining('@') });
    expect((await call('GET', '/api/controller')).body.requested).toBe('1.3.0');
    writeFileSync(resultFile, JSON.stringify({ ok: false, version: '1.3.0', from: '1.2.0', by: 'x', at: 5, error: 'it did not answer' }));
    expect((await call('GET', '/api/controller')).body.result).toEqual({ ok: false, version: '1.3.0', from: '1.2.0', at: 5, error: 'it did not answer' });
    expect(existsSync(requestFile)).toBe(true);
  });

  test('a controller that was not installed by the installer says how to update it', async () => {
    const { cookie } = t.user('owner', 'second@example.com');
    expect(await t.call('POST', '/api/controller/update', { cookie, body: { version: '1.3.0' } })).toMatchObject({
      status: 409, body: { message: expect.stringContaining('was not installed with install.sh') },
    });
  });
});
