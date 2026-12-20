import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConnectionLostError } from '@dbpilot/core';
import { FakeServer } from '@dbpilot/cluster/testing';
import { ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { poolSize } from '../routes/clusters.ts';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
let server: FakeServer;
let token: string;
let dns: Record<string, string[]>;
let cloudflare: (url: string) => Response;
const addServer = (name: string) => {
  writeFileSync(join(t.dir, 'key'), 'key', { mode: 0o600 });
  new ServerStore(t.db).add({
    id: name, name, host: '10.0.0.5', port: 22, username: 'dbpilot', keyPath: join(t.dir, 'key'), keySealed: null, hostKey: 'x',
  });
};
beforeEach(async () => {
  server = new FakeServer();
  dns = {};
  cloudflare = () => Response.json({ success: true, result: [{ id: 'f'.repeat(32), name: 'example.com' }] });
  t = await testApp({
    ssh: { scanHostKey: async () => '', openSsh: server.openSsh },
    cluster: {
      connectMongo: server.connectMongo, helperFile: () => FakeServer.HELPER, importsDir: '', wait: server.wait,
      resolve: async (name) => dns[name] ?? [],
      fetch: (async (url: string) => cloudflare(url)) as typeof fetch,
    },
  });
  addServer('db1');
  ({ token } = t.user('owner'));
});
afterEach(() => t.close());

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: object) => t.call(method, url, { token, body });
const finished = async (response: { status: number; text: string; body: { operationId: string } }, status = 'succeeded') => {
  expect([response.status, response.text]).toEqual([202, expect.any(String)]);
  const read = async () => (await call('GET', `/api/operations/${response.body.operationId}`)).body;
  await expect.poll(async () => (await read()).status, { interval: 5 }).not.toMatch(/planned|running/);
  expect(await read()).toMatchObject({ status });
  return read();
};
const CREATE = { name: 'shop', server: 'db1', address: '10.0.0.5' };
const create = (change = {}) => call('POST', '/api/clusters', { ...CREATE, ...change }).then((r) => finished(r));
const shop = async () => (await call('GET', '/api/clusters/shop')).body;

describe('databases', () => {
  test('creates one, lists it, and shows its CA', async () => {
    await create();
    expect((await call('GET', '/api/clusters')).body.clusters).toMatchObject([
      { name: 'shop', servers: ['db1'], status: 'ready', problem: null, operationId: null },
    ]);
    expect(await shop()).toMatchObject({
      connectionString: 'mongodb://<user>:<password>@10.0.0.5:27017/<database>?tls=true&authSource=admin&replicaSet=shop&maxPoolSize=100',
      maxConnections: 1000, users: [], rules: [], latestOperation: { type: 'create', status: 'succeeded' },
    });
    const ca = await t.app.inject({ url: '/api/clusters/shop/ca.pem', headers: { authorization: `Bearer ${token}` } });
    expect(ca.body).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(ca.body).not.toContain('PRIVATE');
    expect(t.audit.list({ limit: 10 }).map((e) => e.action)).toEqual(expect.arrayContaining(['cluster.create', 'operation.create']));
  });

  test('a server holds one database, also after that one is deleted', async () => {
    await create();
    const again = await call('POST', '/api/clusters', { ...CREATE, name: 'other' });
    expect(again).toMatchObject({ status: 409, body: { message: expect.stringContaining('db1 already holds the data of "shop"') } });
    expect((await call('DELETE', '/api/clusters/shop', { confirm: 'wrong' })).status).toBe(422);
    await finished(await call('DELETE', '/api/clusters/shop', { confirm: 'shop' }));
    expect((await call('GET', '/api/clusters/shop')).status).toBe(404);
    expect((await call('POST', '/api/clusters', CREATE)).status).toBe(409);
    addServer('db2');
    server = Object.assign(server, new FakeServer(), { openSsh: server.openSsh, connectMongo: server.connectMongo, wait: server.wait });
    await create({ server: 'db2' });
  });

  describe('reset of a server', () => {
    const reset = (name = 'db1', confirm = name) => call('POST', `/api/servers/${name}/reset`, { confirm });
    const listed = async () => (await call('GET', '/api/servers')).body.servers[0];
    /** A person gives the login user full sudo again, as for any new server. */
    const regrantSudo = () => server.files.set('/etc/sudoers.d/dbpilot-lab', 'full sudo');
    const deleteShop = async () => finished(await call('DELETE', '/api/clusters/shop', { confirm: 'shop' }));

    test('removes the old data, so that a new database can use the server', async () => {
      await create();
      await deleteShop();
      expect(await listed()).toMatchObject({ usedBy: 'shop', canReset: true });
      expect((await reset('db1', 'wrong')).status).toBe(422);
      const done = await finished(await reset());
      expect(done).toMatchObject({ type: 'reset-server', clusterName: 'shop' });
      expect(await listed()).toMatchObject({ usedBy: null, canReset: false });
      expect(Object.keys(server.receipts)).toEqual(['server.reset']);
      expect(server.replicaSet).toBeNull();
      expect(t.audit.list({ limit: 10 }).map((e) => `${e.action} ${e.target} ${e.result}`)).toContain('server.reset db1 ok');
      expect(server.packages).toEqual({});
      regrantSudo();
      await create({ name: 'other' });
      expect(server.replicaSet?._id).toBe('other');
    });

    test('is refused for a database that is in use, a free server and a missing one', async () => {
      expect(await reset()).toMatchObject({ status: 409, body: { message: expect.stringContaining('holds no old data') } });
      await create();
      expect(await reset()).toMatchObject({ status: 409, body: { message: expect.stringContaining('in use by "shop"') } });
      expect((await listed()).canReset).toBe(false);
      expect((await reset('nope')).status).toBe(404);
      expect(server.replicaSet?._id).toBe('shop');
    });

    test('does not touch a server where dbpilot never stopped MongoDB', async () => {
      await create();
      server.down = true;
      await finished(await call('DELETE', '/api/clusters/shop', { confirm: 'shop', serverIsGone: true }));
      server.down = false;
      server.mongod = { active: 'active', enabled: 'enabled' };
      const result = await finished(await reset(), 'failed');
      expect(result.error).toContain('did not stop MongoDB');
      expect(await listed()).toMatchObject({ usedBy: 'shop', canReset: true });
      expect(server.replicaSet?._id).toBe('shop');
    });

    test('continues after a lost connection, and does not wipe twice', async () => {
      await create();
      await deleteShop();
      server.trouble = (command) => (command === 'helper server.reset' ? () => { throw new ConnectionLostError('cable'); } : undefined);
      const started = await reset();
      await finished(started, 'unknown');
      expect(await listed()).toMatchObject({ usedBy: 'shop' });
      server.trouble = undefined;
      const before = server.changes.filter((c) => c === 'server.reset').length;
      expect((await call('POST', `/api/operations/${started.body.operationId}/resume`)).status).toBe(202);
      await expect.poll(async () => (await listed()).usedBy, { interval: 5 }).toBeNull();
      expect(server.changes.filter((c) => c === 'server.reset').length).toBe(before);
    });

    test('a reset from an older operation does not count for a new one', async () => {
      await create();
      await deleteShop();
      await finished(await reset());
      regrantSudo();
      await create({ name: 'other' });
      await finished(await call('DELETE', '/api/clusters/other', { confirm: 'other' }));
      server.receipts['mongodb.retire'] = { operationId: 'x', argsSha256: 'y' };
      const before = server.changes.filter((c) => c === 'server.reset').length;
      await finished(await reset());
      expect(server.changes.filter((c) => c === 'server.reset').length).toBe(before + 1);
    });
  });

  test('the server list names the database, and a check no longer blocks on it', async () => {
    expect((await call('GET', '/api/servers')).body.servers[0].usedBy).toBeNull();
    await create();
    expect((await call('GET', '/api/servers')).body.servers[0].usedBy).toBe('shop');
    const { findings } = (await call('POST', '/api/servers/db1/check')).body;
    expect(findings.map((f: { code: string }) => f.code)).not.toEqual(expect.arrayContaining(['sudo']));
    expect(findings.map((f: { code: string }) => f.code)).not.toContain('mongodb');
  });

  test.each([
    [{ name: 'Shop' }, 400], [{ name: 'shop-' }, 400], [{ address: 'db.example.com' }, 400], [{ maxConnections: 5 }, 400],
    [{ server: 'nope' }, 404], [{ extra: 1 }, 400],
  ])('refuses %j', async (change, status) => {
    expect((await call('POST', '/api/clusters', { ...CREATE, ...change })).status).toBe(status);
    expect((await call('GET', '/api/clusters')).body.clusters).toEqual([]);
  });

  test('behind NAT, applications connect to the public address only', async () => {
    await create({ publicAddress: '203.0.113.9' });
    const { connectionString } = await shop();
    expect(connectionString).toContain('@203.0.113.9:27017/');
    expect(connectionString).toContain('directConnection=true');
    expect(connectionString).not.toContain('replicaSet');
  });

  test('a server that is gone can be forgotten', async () => {
    await create();
    server.down = true;
    const result = await finished(await call('DELETE', '/api/clusters/shop', { confirm: 'shop', serverIsGone: true }));
    expect(result.type).toBe('forget');
  });
});

test('a server that died during an operation can be forgotten', async () => {
  server.trouble = (command) => {
    if (command === 'helper mongodb.install') server.down = true;
    if (server.down) throw new ConnectionLostError('cable');
    return undefined;
  };
  const first = await call('POST', '/api/clusters', CREATE);
  await finished(first, 'unknown');
  expect((await call('DELETE', '/api/clusters/shop', { confirm: 'shop' })).status).toBe(409);
  await finished(await call('DELETE', '/api/clusters/shop', { confirm: 'shop', serverIsGone: true }));
  expect((await call('GET', `/api/operations/${first.body.operationId}`)).body).toMatchObject({
    status: 'failed', error: expect.stringContaining('server is gone'),
  });
  expect((await call('GET', '/api/clusters')).body.clusters).toEqual([]);
});

describe('users', () => {
  test('the password is shown once and never again', async () => {
    await create();
    const added = await call('POST', '/api/clusters/shop/users', { username: 'app', database: 'shop', instances: 20 });
    await finished(added);
    const { password, connectionString } = added.body;
    expect(password).toHaveLength(32);
    expect(connectionString).toBe(
      `mongodb://app:${password}@10.0.0.5:27017/shop?tls=true&authSource=admin&replicaSet=shop&maxPoolSize=40`,
    );
    expect(server.users.get('app')?.password).toBe(password);
    expect(JSON.stringify(await shop())).not.toContain(password);
    expect(t.logs.join('')).not.toContain(password);
    expect(JSON.stringify(t.audit.list({ limit: 50 }))).not.toContain(password);

    const changed = await call('POST', '/api/clusters/shop/users/app/password', {});
    await finished(changed);
    expect(changed.body.password).not.toBe(password);
    expect(server.users.get('app')?.password).toBe(changed.body.password);

    await finished(await call('DELETE', '/api/clusters/shop/users/app'));
    expect((await shop()).users).toEqual([]);
  });

  test.each([
    { username: 'dbpilot-admin', database: 'shop' }, { username: 'a b', database: 'shop' },
    { username: 'app', database: 'admin' }, { username: 'app', database: 'a.b' }, { username: 'app', database: 'shop', role: 'root' },
  ])('refuses %j', async (body) => {
    await create();
    expect((await call('POST', '/api/clusters/shop/users', body)).status).toBe(400);
  });

  test('the same user twice is refused and changes nothing', async () => {
    await create();
    const add = () => call('POST', '/api/clusters/shop/users', { username: 'app', database: 'shop' });
    const first = await add();
    await finished(first);
    expect((await add()).status).toBe(409);
    expect(server.users.get('app')?.password).toBe(first.body.password);
    expect((await shop()).latestOperation.id).toBe(first.body.operationId);
  });
});

describe('access', () => {
  test('allows an address and removes it', async () => {
    await create();
    await finished(await call('POST', '/api/clusters/shop/access', { value: '203.0.113.7', note: 'app' }));
    expect(server.rules?.clients).toEqual(['203.0.113.7/32']);
    const [rule] = (await shop()).rules;
    expect(rule).toMatchObject({ value: '203.0.113.7/32', state: 'ready', note: 'app' });
    await finished(await call('DELETE', `/api/clusters/shop/access/${rule.id}`));
    expect(server.rules?.clients).toEqual([]);
    expect((await call('DELETE', `/api/clusters/shop/access/${rule.id}`)).status).toBe(404);
  });

  test('everyone needs a typed confirmation', async () => {
    await create();
    const open = (confirm?: string) => call('POST', '/api/clusters/shop/access', { value: '0.0.0.0/0', ...(confirm && { confirm }) });
    expect(await open()).toMatchObject({ status: 422, body: { error: 'not_confirmed' } });
    expect((await open('yes')).status).toBe(422);
    await finished(await open('0.0.0.0/0'));
    expect(server.rules?.clients).toEqual(['0.0.0.0/0']);
  });

  test('a domain must have an address now', async () => {
    await create();
    expect((await call('POST', '/api/clusters/shop/access', { value: 'app.example.com' })).status).toBe(400);
    dns['app.example.com'] = ['203.0.113.8'];
    await finished(await call('POST', '/api/clusters/shop/access', { value: 'app.example.com' }));
    expect(server.rules?.clients).toEqual(['203.0.113.8/32']);
  });
});

test('nothing starts while another operation is unfinished', async () => {
  server.down = true;
  const first = await call('POST', '/api/clusters', CREATE);
  await finished(first, 'unknown');
  expect((await call('DELETE', '/api/clusters/shop', { confirm: 'shop' })).status).toBe(409);
  expect((await call('POST', '/api/clusters/shop/users', { username: 'app', database: 'shop' })).status).toBe(409);
  server.down = false;
  expect((await call('POST', `/api/operations/${first.body.operationId}/resume`)).status).toBe(202);
  await finished(first);
  expect((await call('POST', `/api/operations/${first.body.operationId}/resume`)).status).toBe(409);
  expect((await call('POST', '/api/operations/nope/resume')).status).toBe(404);
});

test('connections, certificate and the lock-out test', async () => {
  await create();
  await finished(await call('POST', '/api/clusters/shop/connections', { maxConnections: 500 }));
  expect((await shop()).maxConnections).toBe(500);
  expect(server.configured['maxConnections']).toBe(500);
  await finished(await call('POST', '/api/clusters/shop/certificate'));
  await finished(await call('POST', '/api/clusters/shop/firewall-test'));
});

describe('Cloudflare settings', () => {
  const TOKEN = 'cloudflare-token-1234567890';
  test('are checked, then saved without showing the token', async () => {
    const saved = await call('POST', '/api/dns', { zone: 'example.com', token: TOKEN });
    expect(saved).toMatchObject({ status: 200, body: { zone: 'example.com' } });
    expect((await call('GET', '/api/dns')).text).toBe('{"zone":"example.com"}');
    expect(t.logs.join('')).not.toContain(TOKEN);
  });
  test('a refused token is not saved', async () => {
    cloudflare = () => Response.json({ success: false, errors: [{ message: 'Invalid access token' }] }, { status: 403 });
    expect(await call('POST', '/api/dns', { zone: 'example.com', token: TOKEN })).toMatchObject({
      status: 502, body: { message: expect.stringContaining('Invalid access token') },
    });
    expect((await call('GET', '/api/dns')).body.zone).toBeNull();
  });
  test('names need the settings first', async () => {
    await create();
    expect((await call('POST', '/api/clusters/shop/dns')).status).toBe(409);
  });
});

test.each([[1000, 1, 100], [1000, 20, 40], [100, 1000, 1], [64_000, 1, 100]])(
  'pool for %i connections and %i instances: %i', (max, instances, size) => expect(poolSize(max, instances)).toBe(size));
