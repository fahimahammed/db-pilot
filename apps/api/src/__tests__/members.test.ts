import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeNetwork, FakeServer } from '@dbpilot/cluster/testing';
import { ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
let net: FakeNetwork;
let token: string;
const ip = (n: number) => `10.0.0.${n + 4}`;
const place = (n: number, changes = {}) => ({ server: `db${n}`, address: ip(n), ...changes });
beforeEach(async () => {
  net = new FakeNetwork(...[1, 2, 3, 4].map((n) => new FakeServer(ip(n))));
  t = await testApp({
    ssh: { scanHostKey: async () => '', openSsh: net.openSsh },
    cluster: {
      connectMongo: net.connectMongo, helperFile: () => FakeServer.HELPER, importsDir: '', wait: net.wait, resolve: async () => [],
      fetch: (async () => Response.json({ success: true, result: [] })) as typeof fetch,
    },
  });
  writeFileSync(join(t.dir, 'key'), 'key', { mode: 0o600 });
  for (const n of [1, 2, 3, 4]) {
    new ServerStore(t.db).add({
      id: `s${n}`, name: `db${n}`, host: ip(n), port: 22, username: 'dbpilot', keyPath: join(t.dir, 'key'), keySealed: null,
      hostKey: `key${n}`, location: `zone-${n}`,
    });
  }
  ({ token } = t.user('owner'));
});
afterEach(() => t.close());

const call = (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, body?: object) => t.call(method, url, { token, body });
const finished = async (response: { status: number; text: string; body: { operationId: string } }, status = 'succeeded') => {
  expect([response.status, response.text]).toEqual([202, expect.any(String)]);
  const read = async () => (await call('GET', `/api/operations/${response.body.operationId}`)).body;
  await expect.poll(async () => (await read()).status, { interval: 5 }).not.toMatch(/planned|running/);
  expect(await read()).toMatchObject({ status });
  return read();
};
const create = (others: object[] = [place(2), place(3)], changes = {}) =>
  call('POST', '/api/clusters', { name: 'shop', ...place(1), others, ...changes });
const shop = async () => (await call('GET', '/api/clusters/shop')).body;
const look = () => t.app.monitor.measureAll();
const members = '/api/clusters/shop/members';

describe('three servers', () => {
  test('are created, and applications get all of them', async () => {
    await finished(await create());
    await look();
    const detail = await shop();
    expect(detail).toMatchObject({
      servers: ['db1', 'db2', 'db3'], level: 'high', problem: null,
      connectionString: 'mongodb://<user>:<password>@10.0.0.5:27017,10.0.0.6:27017,10.0.0.7:27017/<database>?tls=true&authSource=admin&replicaSet=shop&maxPoolSize=100',
    });
    expect(detail.members).toMatchObject([
      { name: 'n1', server: 'db1', state: 'primary', votes: true, isJoining: false, location: 'zone-1' },
      { name: 'n2', server: 'db2', state: 'secondary', votes: true, lagSeconds: 0 }, { name: 'n3', server: 'db3' },
    ]);
    expect(detail.elections).toMatchObject([{ primary: 'n1' }]);
  });

  test('two are refused, because they would look safer than they are', async () => {
    expect(await create([place(2)])).toMatchObject({ status: 400, body: { message: expect.stringContaining('one or three') } });
  });

  test('FR-11: the same server is refused, the same place needs a confirmation', async () => {
    expect(await create([place(2), place(2)])).toMatchObject({ status: 400, body: { message: expect.stringContaining('twice') } });
    new ServerStore(t.db).setLocation('s2', 'zone-1');
    const refused = await create();
    expect(refused).toMatchObject({ status: 422, body: { error: 'not_confirmed', message: expect.stringContaining('both in zone-1') } });
    expect((await call('GET', '/api/clusters')).body.clusters).toEqual([]);
    await finished(await create(undefined, { acceptPlacement: true }));
  });

  test('behind NAT without names, only the private network can use all of them', async () => {
    const nat = (n: number) => place(n, { publicAddress: `203.0.113.${n}` });
    await finished(await create([nat(2), nat(3)], nat(1)));
    expect(await shop()).toMatchObject({
      connectionString: expect.stringContaining('@10.0.0.5:27017,10.0.0.6:27017,10.0.0.7:27017/'),
      connectionNote: expect.stringContaining('private network'),
    });
  });
});

describe('growth', () => {
  test('one becomes two, then three', async () => {
    await finished(await create([]));
    expect((await shop()).connectionNote).toBeNull();
    await finished(await call('POST', members, { servers: [place(2)] }));
    await look();
    expect(await shop()).toMatchObject({ level: 'copy', members: [{ votes: true }, { votes: false }] });
    await finished(await call('POST', members, { servers: [place(3)] }));
    await look();
    expect((await shop()).level).toBe('high');
    expect((await call('POST', members, { servers: [place(4)] })).status).toBe(409);
  });
  test('compares new servers with the old ones', async () => {
    await finished(await create([]));
    new ServerStore(t.db).setLocation('s2', 'ZONE-1');
    expect((await call('POST', members, { servers: [place(2)] })).status).toBe(422);
    expect((await call('POST', members, { servers: [{ ...place(2), address: ip(1) }], acceptPlacement: true })).status).toBe(400);
    expect((await shop()).members).toHaveLength(1);
  });
  test('nothing is saved while the database has a problem', async () => {
    await finished(await create());
    net.servers[1]!.lag = 99;
    await look();
    expect(await call('POST', `${members}/n3/replace`, { ...place(4), confirm: 'n3' })).toMatchObject({ status: 409, body: { message: expect.stringContaining('99 seconds') } });
    expect((await shop()).members).toHaveLength(3);
  });
});

describe('repairs', () => {
  test('switchover', async () => {
    await finished(await create());
    expect((await call('POST', '/api/clusters/shop/switchover')).status).toBe(409);
    await look();
    await finished(await call('POST', '/api/clusters/shop/switchover'));
    expect(net.primary).toBe(net.servers[1]);
  });

  test('a server that is gone is replaced, also while another change waits for it', async () => {
    await finished(await create());
    net.servers[0]!.down = true;
    await finished(await call('POST', '/api/clusters/shop/access', { value: '198.51.100.7' }), 'unknown');
    await look();
    const replace = (body: object) => call('POST', `${members}/n1/replace`, { ...place(4), ...body });
    expect((await replace({ confirm: 'n2', serverIsGone: true })).status).toBe(422);
    expect(await replace({ confirm: 'n1' })).toMatchObject({ status: 409 });
    await finished(await replace({ confirm: 'n1', serverIsGone: true }));
    await look();
    expect(await shop()).toMatchObject({ level: 'high', servers: ['db2', 'db3', 'db4'] });
  });

  test('a server that answers is not gone', async () => {
    await finished(await create());
    await look();
    expect(await call('DELETE', `${members}/n3`, { confirm: 'n3', serverIsGone: true })).toMatchObject({ status: 409, body: { message: expect.stringContaining('db3 answers') } });
    await finished(await call('DELETE', `${members}/n3`, { confirm: 'n3' }));
    expect((await shop()).members).toHaveLength(2);
    expect((await call('DELETE', `${members}/n9`, { confirm: 'n9' })).status).toBe(404);
  });

  test('recovery needs an owner, a typed name, a clear statement, and a database that stopped', async () => {
    await finished(await create());
    await look();
    const recover = (body: object, as = token) => t.call('POST', '/api/clusters/shop/recover', { token: as, body: { survivor: 'n3', confirm: 'shop', othersAreDestroyed: true, ...body } });
    expect(await recover({})).toMatchObject({ status: 409, body: { message: expect.stringContaining('has a primary') } });
    net.servers[0]!.down = net.servers[1]!.down = true;
    await look();
    expect(await shop()).toMatchObject({ level: 'stopped', problem: expect.stringContaining('Bring back') });
    expect((await shop()).members[2].lastWriteAt).toEqual(expect.any(Number));
    expect((await recover({}, t.user('operator').token)).status).toBe(403);
    expect((await recover({ confirm: 'shopp' })).status).toBe(422);
    expect((await recover({ othersAreDestroyed: false })).status).toBe(400);
    await finished(await recover({}));
    await look();
    expect(await shop()).toMatchObject({ level: 'single', servers: ['db3'], problem: null });
  });
});

test('the place of a server can be changed', async () => {
  expect((await call('PATCH', '/api/servers/db1', { location: ' Frankfurt 1 ' })).status).toBe(200);
  expect((await call('GET', '/api/servers')).body.servers[0].location).toBe('Frankfurt 1');
  expect((await call('PATCH', '/api/servers/nope', { location: '' })).status).toBe(404);
});
