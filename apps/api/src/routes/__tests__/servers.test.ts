import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConnectionLostError, HostKeyMismatchError, type RemoteSession } from '@dbpilot/core';
import { ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type TestApp, testApp } from '../../testing.ts';

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-key-line\n-----END OPENSSH PRIVATE KEY-----\n';
const HOST_KEY = `SHA256:${'a'.repeat(43)}`;
const OUTPUT: Record<string, string> = {
  'cat /etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n',
  'uname -m': 'x86_64\n',
  'uname -r': '6.8.0-50-generic\n',
  'ls -1 /boot': 'vmlinuz-6.8.0-50-generic\n',
  'grep -c -w avx /proc/cpuinfo': '2\n',
  'cat /proc/meminfo': 'MemTotal: 4194304 kB\n',
  'df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib':
    'h\n/dev/vdb1 xfs 51200M 10240M 40960M 20% /var/lib\n',
  'timedatectl show -p NTPSynchronized --value': 'yes\n',
};

let t: TestApp;
let cookie: string;
let calls: string[];
let remote: Record<string, string>;
let sshError: Error | undefined;
beforeEach(async () => {
  calls = [];
  remote = { ...OUTPUT };
  sshError = undefined;
  const session: RemoteSession = {
    exec: async (command) => ({
      code: command === 'command -v mongod' ? 1 : 0, stdout: remote[command] ?? '', stderr: '',
    }),
    close: () => { calls.push('close'); },
    forward: async () => { throw new Error('not expected'); },
  };
  t = await testApp({
    ssh: {
      scanHostKey: async ({ host, port }) => {
        if (sshError) throw sshError;
        calls.push(`scan ${host}:${port}`);
        return HOST_KEY;
      },
      openSsh: async (target, expected) => {
        if (sshError) throw sshError;
        expect(target.privateKey).toBe(KEY);
        calls.push(`login ${target.username}@${target.host}:${target.port} ${expected}`);
        return session;
      },
    },
  });
  cookie = t.user('owner').cookie;
});
afterEach(() => t.close());

const input = { name: 'db1', host: '10.0.0.5', port: 22, username: 'dbpilot', privateKey: KEY, hostKey: HOST_KEY };
const add = (change = {}) => t.call('POST', '/api/servers', { cookie, body: { ...input, ...change } });
const check = (name = 'db1') => t.call('POST', `/api/servers/${name}/check`, { cookie });
const actions = () => t.audit.list({ limit: 20 }).map((e) => `${e.action} ${e.target} ${e.result}`);

test('scan returns the fingerprint to compare', async () => {
  const response = await t.call('POST', '/api/servers/scan', { cookie, body: { host: '10.0.0.5' } });
  expect(response).toMatchObject({ status: 200, body: { hostKey: HOST_KEY } });
  expect(calls).toEqual(['scan 10.0.0.5:22']);
});

test('add logs in with the confirmed host key, then saves', async () => {
  const response = await add();
  expect(response.status).toBe(201);
  expect(calls).toEqual([`login dbpilot@10.0.0.5:22 ${HOST_KEY}`, 'close']);
  const list = await t.call('GET', '/api/servers', { cookie });
  expect(list.body.servers).toEqual([
    { id: response.body.id, name: 'db1', host: '10.0.0.5', port: 22, username: 'dbpilot', hostKey: HOST_KEY, location: '', usedBy: null, canReset: false }]);
  expect(actions()).toEqual(['server.add db1 ok']);
});

test('the private key is stored encrypted and never shown', async () => {
  const texts = [(await add()).text, (await check()).text, (await t.call('GET', '/api/servers', { cookie })).text];
  texts.push(t.logs.join(''), JSON.stringify(t.audit.list({ limit: 10 })));
  for (const f of readdirSync(t.dataDir)) texts.push(readFileSync(join(t.dataDir, f), 'latin1'));
  for (const text of texts) expect(text).not.toContain('secret-key-line');
  const saved = new ServerStore(t.db).getByName('db1');
  expect(saved.keyPath).toBeNull();
  expect(() => t.keys.unseal(saved.keySealed ?? Buffer.alloc(0), 'server:other:ssh-key')).toThrow();
});

test('nothing is saved when login fails', async () => {
  sshError = new Error(`login refused ${KEY}\u001b[2J`);
  const response = await add();
  expect(response.status).toBe(502);
  expect(response.body.message).toContain('login refused');
  expect(response.body.message).not.toMatch(/secret-key-line|\p{Cc}/u);
  expect(new ServerStore(t.db).list()).toEqual([]);
  expect(actions()).toEqual(['server.add db1 failed']);
});

test('a changed host key is refused', async () => {
  await add();
  sshError = new HostKeyMismatchError('showed SHA256:new');
  expect(await check()).toMatchObject({ status: 409, body: { error: 'host_key_changed' } });
  expect(actions()[0]).toBe('server.check db1 failed');
});

test('a name can be used once, and a duplicate does not connect', async () => {
  await add();
  calls.length = 0;
  expect((await add()).status).toBe(409);
  expect(calls).toEqual([]);
});

test('the same name added twice at the same moment is saved once', async () => {
  const results = await Promise.all([add(), add()]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
});

test.each([
  { name: 'DB 1' }, { name: '' }, { host: '' }, { host: 'a b' }, { port: 0 }, { port: 65536 },
  { username: '' }, { username: 'a;b' }, { hostKey: 'SHA256:short' }, { privateKey: '' },
])('bad input is refused before connecting: %o', async (change) => {
  expect((await add(change)).status).toBe(400);
  expect(calls).toEqual([]);
});

test('check reports a ready server', async () => {
  await add();
  expect(await check()).toMatchObject({ status: 200, body: { ready: true, findings: [] } });
  expect(calls.at(-1)).toBe('close');
});

test('check reports what blocks a server', async () => {
  await add();
  remote['uname -r'] = '7.0.0-1021-aws\n';
  const { body } = await check();
  expect(body).toMatchObject({ ready: false, findings: [{ code: 'kernel', level: 'block' }] });
});

test.each([
  ['unreadable output', () => { remote['uname -r'] = ''; }, /could not read the kernel/i],
  ['a lost connection', () => { sshError = new ConnectionLostError('gone'); }, /gone/],
])('check explains %s', async (_name, breakIt, message) => {
  await add();
  breakIt();
  const response = await check();
  expect(response.status).toBe(502);
  expect(response.body.message).toMatch(message);
});

test('an unknown server is 404', async () => expect((await check('nope')).status).toBe(404));

test('a viewer cannot add a server, and the attempt is recorded', async () => {
  const viewer = t.user('viewer');
  const response = await t.call('POST', '/api/servers', { cookie: viewer.cookie, body: input });
  expect(response.status).toBe(403);
  expect(t.audit.list({ limit: 1 })[0]).toMatchObject({
    actor: viewer.email, action: 'POST /api/servers', result: 'refused',
  });
  expect(calls).toEqual([]);
});

test('a missing key file is explained and recorded', async () => {
  new ServerStore(t.db).add({
    id: 'x', name: 'db5', host: 'h', port: 22, username: 'u', keyPath: '/nope/key', keySealed: null, hostKey: HOST_KEY,
  });
  const response = await check('db5');
  expect(response.status).toBe(502);
  expect(response.body.message).toContain('/nope/key');
  expect(actions()).toEqual(['server.check db5 failed']);
});
