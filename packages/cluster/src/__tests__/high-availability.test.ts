import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBucket } from '@dbpilot/backup/testing';
import { ConnectionLostError } from '@dbpilot/core';
import { AlertStore, BackupStore, ClusterStore, type Database, KeyRing, openDatabase, ServerStore, SqliteOperationStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Place, planCluster, planGrow, planRemove, planReplace, planUpdate } from '../create.ts';
import { Monitor } from '../monitor.ts';
import { MONGODB_VERSIONS, type OperationType } from '../operations.ts';
import { checkStorage, planBackupSetup } from '../storage.ts';
import { FakeNetwork, FakeServer } from '../testing.ts';
import { secretContext } from '../tools.ts';
import { type ClusterDeps, planOperation, type StartInput, Worker } from '../worker.ts';

const IPS = ['10.0.0.5', '10.0.0.6', '10.0.0.7', '10.0.0.8'];
const MINUTE = 60_000;
const ZONE = { zone: 'example.com', zoneId: 'f'.repeat(32) };

let dir: string;
let db: Database;
let keys: KeyRing;
let clock: number;
let net: FakeNetwork;
let bucket: FakeBucket;
let records: Record<string, unknown>[];
let cloudflareDown: boolean;
let mails: { subject: string; text: string }[];
let deps: ClusterDeps;
let worker: Worker;
let monitor: Monitor;
let clusters: ClusterStore;
let operations: SqliteOperationStore;

const server = (n: number): FakeServer => net.servers[n - 1]!;
const place = (n: number): Place => ({ serverId: `s${n}`, address: IPS[n - 1]!, publicAddress: `203.0.113.${n}` });

/** A new controller and new servers, for tests that repeat a whole story. */
function open() {
  rmSync(join(dir, 'state'), { recursive: true, force: true });
  rmSync(join(dir, 'master.key'), { force: true });
  db = openDatabase(join(dir, 'state'));
  keys = KeyRing.open(db, join(dir, 'master.key'));
  clusters = new ClusterStore(db);
  operations = new SqliteOperationStore(db);
  net = new FakeNetwork(...IPS.map((ip) => new FakeServer(ip)));
  bucket = new FakeBucket();
  bucket.now = () => clock;
  records = [];
  cloudflareDown = false;
  mails = [];
  for (const s of net.servers) {
    s.now = () => clock;
    s.storage = bucket;
  }
  let next = 1;
  const cloudflare = async (url: string, init: RequestInit) => {
    if (cloudflareDown) throw new Error('network');
    const id = new URL(url).pathname.split('/')[6];
    const body = init.body ? JSON.parse(String(init.body)) as object : {};
    if (init.method === 'POST') records.push({ ...body, id: `r${next++}` });
    if (init.method === 'PUT') records = records.map((r) => (r['id'] === id ? { ...body, id } : r));
    if (init.method === 'DELETE') records = records.filter((r) => r['id'] !== id);
    return Response.json({ success: true, result: init.method === 'GET' ? records : {} });
  };
  deps = {
    db, keys, now: () => clock, importsDir: dir, resolve: async () => ['203.0.113.80'], wait: net.wait, helperFile: () => FakeServer.HELPER,
    fetch: ((url: string, init: RequestInit) =>
      (String(url).includes('dns_records') ? cloudflare(String(url), init) : bucket.fetch(url, init))) as typeof fetch,
    openSsh: net.openSsh, connectMongo: net.connectMongo, log: () => {},
    sendMail: async (_settings, message) => void mails.push(message),
  };
  worker = new Worker(deps);
  monitor = new Monitor(deps, worker);
  IPS.forEach((host, i) => new ServerStore(db).add({
    id: `s${i + 1}`, name: `db${i + 1}`, host, port: 22, username: 'dbpilot', keyPath: join(dir, 'key'), keySealed: null, hostKey: `key${i}`,
  }));
}
async function close() {
  await monitor.stop();
  await worker.stop();
  db.close();
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-ha-'));
  writeFileSync(join(dir, 'key'), 'ssh key', { mode: 0o600 });
  clock = Date.UTC(2026, 11, 16);
  open();
});
afterEach(async () => {
  await close();
  rmSync(dir, { recursive: true });
});

const work = async (id: string) => {
  worker.wake();
  await expect.poll(() => ['planned', 'running'].includes(operations.get(id).status), { interval: 2, timeout: 8000 }).toBe(false);
  return operations.get(id);
};
const ok = async (id: string) => expect(await work(id)).toMatchObject({ error: null, status: 'succeeded' });
const planNew = (count: number) => planCluster(deps, {
  name: 'shop', maxConnections: 1000, ...place(1), ...(count > 1 && { others: [place(2), place(3)].slice(0, count - 1) }),
}, 'me');
const create = async (count: 1 | 3) => {
  const { id, operationId } = planNew(count);
  await ok(operationId);
  return id;
};
const plan = (id: string, type: OperationType, input: StartInput = {}) => planOperation(deps, id, type, 'me', () => input);
const nodeId = (id: string, number: number) => clusters.members(id).find((n) => n.number === number)!.id;
const inSet = () => net.primary?.replicaSet?.members.map((m) => [m._id + 1, m.votes !== 0]) ?? [];
const ALL_VOTE = [[1, true], [2, true], [3, true]];
const level = async (id: string) => {
  await monitor.measureAll();
  return monitor.health(id).level;
};
const useNames = async (id: string) => {
  clusters.saveDns({ ...ZONE, tokenSealed: keys.seal('cf-token', secretContext.dns) });
  await ok(plan(id, 'dns', { params: { zone: ZONE.zone, previousCertificates: clusters.members(id).map((n) => n.certificate) } }));
};
const names = (type: string) => records.filter((r) => r['type'] === type)
  .map((r) => (r['data'] as { target: string } | undefined)?.target ?? r['name']).sort();

describe('three servers', () => {
  test('are created with a vote for each, TLS names, and a firewall that knows the others', async () => {
    const id = await create(3);
    expect(inSet()).toEqual(ALL_VOTE);
    expect(clusters.members(id).map((n) => [n.number, n.state])).toEqual([[1, 'member'], [2, 'member'], [3, 'member']]);
    expect(server(2).rules).toMatchObject({ ssh: { from: ['10.0.0.1/32'] }, clients: ['10.0.0.5/32', '10.0.0.7/32'] });
    expect(new Set(net.servers.slice(0, 3).map((s) => s.certificate)).size).toBe(3);
    for (const s of net.servers.slice(0, 3)) expect(s.files.has('/etc/sudoers.d/dbpilot-lab')).toBe(false);
    expect(await level(id)).toBe('high');
  });

  test('a port that is closed between them is explained', async () => {
    server(3).facts['timeout 5 bash -c \'</dev/tcp/10.0.0.5/27017\''] = '';
    const { operationId } = planNew(3);
    net.servers[1]!.trouble = (command) => {
      if (command.startsWith('timeout 5') && command.includes('10.0.0.5')) net.servers[0]!.rules!.clients = [];
      return undefined;
    };
    expect(await work(operationId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/db2 cannot reach db1 at 10\.0\.0\.5:27017.*security group/) });
  });

  /** NFR-9 for every command on every server. */
  test.each(['create', 'grow', 'replace'] as const)('%s survives a lost connection at every command', { timeout: 300_000 }, async (story) => {
    const begin = async () => {
      if (story === 'create') return planNew(3);
      const id = await create(story === 'grow' ? 1 : 3);
      return { id, operationId: story === 'grow' ? planGrow(deps, id, [place(2), place(3)], 'me') : planReplace(deps, id, nodeId(id, 1), place(4), false, 'me') };
    };
    let count = 0;
    const watch = (at: number, after: boolean) => {
      count = 0;
      for (const s of net.servers) {
        s.trouble = () => {
          if (count++ !== at) return undefined;
          const lose = () => { throw new ConnectionLostError('cable'); };
          return after ? lose : lose();
        };
      }
    };
    const first = await begin();
    watch(-1, false);
    await ok(first.operationId);
    const total = count;
    expect(total).toBeGreaterThan(80);
    const problems: unknown[] = [];
    for (let at = 0; at < total; at++) for (const after of [false, true]) {
      await close();
      open();
      const { id, operationId } = await begin();
      watch(at, after);
      for (let round = 0; round < 6 && (await work(operationId)).status !== 'succeeded'; round++) {
        const { status } = operations.get(operationId);
        if (status === 'failed') worker.resume(operationId);
        await net.wait(MINUTE);
        clock += 61_000;
      }
      const numbers = story === 'replace' ? [2, 3, 4] : [1, 2, 3];
      const result = [operations.get(operationId).status, inSet().map(([n, v]) => (v ? n : `${n} without vote`)).join(), clusters.members(id).length].join(' ');
      if (result !== `succeeded ${numbers.join()} 3`) problems.push([at, after, result, operations.get(operationId).error]);
    }
    expect(problems).toEqual([]);
  });
});

describe('growth', () => {
  test('a second server holds a copy without a vote, and is not called highly available', async () => {
    const id = await create(1);
    expect(await level(id)).toBe('single');
    await ok(planGrow(deps, id, [place(2)], 'me'));
    expect(inSet()).toEqual([[1, true], [2, false]]);
    expect(await level(id)).toBe('copy');
    server(2).down = true;
    expect(net.primary).toBe(server(1));
    server(2).down = false;
    await ok(planGrow(deps, id, [place(3)], 'me'));
    expect(inSet()).toEqual(ALL_VOTE);
    expect(await level(id)).toBe('high');
  });

  test('waits for the copy, keeps the data online, and shows the members meanwhile', async () => {
    const id = await create(1);
    server(1).databases.set('shop', [{ name: 'orders' }]);
    const before = server(1).changes.length;
    server(2).copyRounds = server(3).copyRounds = 1_000_000;
    const operation = planGrow(deps, id, [place(2), place(3)], 'me');
    worker.wake();
    await expect.poll(() => operations.get(operation).steps.find((s) => s.key === 'copy-data')?.status).toBe('running');
    await monitor.measureAll();
    expect(monitor.health(id)).toMatchObject({ level: 'single', problem: null });
    expect(monitor.health(id).members.map((m) => [m.name, m.state, m.votes])).toEqual([['n1', 'primary', true], ['n2', 'copying', false], ['n3', 'copying', false]]);
    expect(inSet()).toEqual([[1, true], [2, false], [3, false]]);
    // A restart of dbpilot in the middle.
    await worker.stop();
    expect(operations.get(operation).status).toBe('unknown');
    worker = new Worker(deps);
    server(2).copying = server(3).copying = 1;
    clock += 61_000;
    await ok(operation);
    expect(inSet()).toEqual(ALL_VOTE);
    expect(server(1).changes.slice(before)).not.toContain('mongodb.install');
    expect(server(3).databases.has('shop')).toBe(true);
  });

  test('a server that stays silent during the copy stops the operation, and can be removed', async () => {
    const id = await create(1);
    server(2).copyRounds = 1_000_000;
    const operation = planGrow(deps, id, [place(2)], 'me');
    worker.wake();
    await expect.poll(() => operations.get(operation).steps.find((s) => s.key === 'copy-data')?.status).toBe('running');
    server(2).mongod.active = 'failed';
    expect(await work(operation)).toMatchObject({ status: 'failed', error: expect.stringContaining('n2 does not answer') });
    expect(() => planGrow(deps, id, [place(3)], 'me')).toThrow(/n2 did not finish joining/);
    await ok(planRemove(deps, id, nodeId(id, 2), true, 'me'));
    expect(inSet()).toEqual([[1, true]]);
    expect(server(1).rules?.clients).toEqual([]);
  });

  test('more than three servers are refused, and so is a server with data', async () => {
    const id = await create(3);
    expect(() => planGrow(deps, id, [place(4)], 'me')).toThrow(/at most 3/);
    expect(() => planReplace(deps, id, nodeId(id, 1), place(2), false, 'me')).toThrow(/already holds/);
  });

  test('a single server gets the same arguments as before, so an older helper understands them', async () => {
    await create(1);
    expect(Object.keys(server(1).configured)).toEqual(['clusterId', 'replicaSet', 'address', 'hostname', 'ca', 'certificate', 'maxConnections']);
  });
});

describe('other changes on three servers', () => {
  test('an address is allowed on the servers that answer, and on the last one when it returns', async () => {
    const id = await create(3);
    server(3).down = true;
    clusters.addRule({ id: 'r', clusterId: id, purpose: 'database', value: '198.51.100.7/32', note: '', resolved: ['198.51.100.7/32'], resolvedAt: null });
    const operation = plan(id, 'access');
    expect(await work(operation)).toMatchObject({ status: 'unknown', error: expect.stringContaining('db3') });
    expect(server(1).rules?.clients).toContain('198.51.100.7/32');
    expect(server(2).rules?.clients).toContain('198.51.100.7/32');
    expect(clusters.rules(id)[0]?.state).toBe('saving');
    // The database is degraded, and that must be visible although the operation waits.
    expect(await level(id)).toBe('reduced');
    server(3).down = false;
    clock += 61_000;
    await ok(operation);
    expect(server(3).rules?.clients).toContain('198.51.100.7/32');
  });

  test('a failover in the middle of a change is followed', async () => {
    const id = await create(3);
    clusters.addUser({ clusterId: id, username: 'app', database: 'shop', role: 'readWrite' });
    const old = net.primary!;
    old.trouble = (command) => {
      if (command === 'mongo createUser') old.mongod.active = 'failed';
      return undefined;
    };
    const operation = plan(id, 'save-user', { params: { username: 'app' }, secret: 'a-password-for-the-app-1234' });
    for (let i = 0; i < 3 && (await work(operation)).status !== 'succeeded'; i++) clock += 61_000;
    expect(operations.get(operation).status).toBe('succeeded');
    expect(net.primary).not.toBe(old);
    expect(net.primary?.users.has('app')).toBe(true);
  });

  test('a new connection limit restarts one server at a time, the primary last', async () => {
    const id = await create(3);
    const old = net.primary!;
    const order: string[] = [];
    for (const s of net.servers) {
      s.trouble = (command) => {
        if (command === 'helper mongodb.configure') order.push(s === net.primary ? 'primary' : s.address);
        return undefined;
      };
    }
    clusters.setMaxConnections(id, 500);
    await ok(plan(id, 'connections'));
    expect(order).toHaveLength(3);
    expect(order).not.toContain('primary');
    expect(order.at(-1)).toBe(old.address);
    expect(net.servers.slice(0, 3).map((s) => s.configured['maxConnections'])).toEqual([500, 500, 500]);

    net.servers.slice(0, 3).find((s) => s !== net.primary)!.lag = 60;
    clusters.setMaxConnections(id, 600);
    expect(await work(plan(id, 'connections'))).toMatchObject({ status: 'failed', error: expect.stringContaining('60 seconds behind') });
    expect(net.servers.slice(0, 3).map((s) => s.configured['maxConnections'])).toEqual([500, 500, 500]);
  });

  test('certificates, names, the lock-out test, and deletion', async () => {
    const id = await create(3);
    const old = clusters.members(id).map((n) => n.certificate);
    await ok(plan(id, 'certificate', { params: { previousCertificates: old } }));
    const renewed = clusters.members(id).map((n) => n.certificate.replace(/\s/g, ''));
    expect(net.servers.slice(0, 3).map((s) => s.certificate.replace(/\s/g, ''))).toEqual(renewed);
    expect(renewed.some((c) => old.map((o) => o.replace(/\s/g, '')).includes(c))).toBe(false);

    await useNames(id);
    const wanted = [1, 2, 3].map((n) => `n${n}.shop.db.example.com`);
    expect(net.primary?.replicaSet?.members.map((m) => m.host)).toEqual(wanted.map((w) => `${w}:27017`));
    expect(names('SRV')).toEqual(wanted);
    expect(names('A')).toEqual([...wanted, 'primary.shop.db.example.com']);
    // FR-22: the names lead to the private addresses on the servers.
    expect(server(1).configured['hosts']).toEqual([{ address: IPS[1], hostname: wanted[1] }, { address: IPS[2], hostname: wanted[2] }]);

    const primary = net.primary;
    await ok(plan(id, 'firewall-test'));
    expect(net.primary).toBe(primary);
    expect(net.servers.slice(0, 3).every((s) => s.saved === s.rules)).toBe(true);

    await ok(plan(id, 'delete'));
    expect(net.servers.slice(0, 3).map((s) => [s.mongod.active, s.rules?.clients])).toEqual(Array(3).fill(['inactive', []]));
    expect(records).toEqual([]);
  });

  test('backups run on every server, go on after a failover, and follow a new member', async () => {
    const id = await create(3);
    const storage = await checkStorage(deps, {
      endpoint: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`, region: 'auto', bucket: 'shop-backups', accessKeyId: 'key',
      secretAccessKey: 'storage-secret', token: 'cloudflare-token', retentionDays: 7, startMinute: 120,
    });
    await ok(planBackupSetup(deps, id, storage, 'me'));
    expect(net.servers.slice(0, 3).map((s) => s.agent.active)).toEqual(['active', 'active', 'active']);
    expect(server(2).backupArgs).toMatchObject({ member: '10.0.0.6:27017' });
    net.primary!.down = true;
    const operation = plan(id, 'backup', { params: { label: '', keep: false } });
    await ok(operation);
    expect(new BackupStore(db).settings(id)?.state).toBe('ready');
    await monitor.measureAll();
    expect(net.primary?.databases.get('dbpilot.markers')).toHaveLength(1);
    await ok(planReplace(deps, id, nodeId(id, 1), place(4), true, 'me'));
    expect(server(4).agent.active).toBe('active');
  });
});

describe('switchover', () => {
  const switchOver = (id: string) => plan(id, 'switchover', { params: { from: nodeId(id, net.servers.indexOf(net.primary!) + 1) } });
  test('another server takes over, and nothing restarts', async () => {
    const id = await create(3);
    const old = net.primary;
    const before = net.servers.map((s) => s.changes.length);
    await ok(switchOver(id));
    expect(net.primary).not.toBe(old);
    expect(net.servers.map((s) => s.changes.length)).toEqual(before);
  });
  test('is refused while a server is behind or away', async () => {
    const id = await create(3);
    const old = net.primary;
    server(3).lag = 30;
    expect(await work(switchOver(id))).toMatchObject({ status: 'failed', error: expect.stringContaining('n3 is 30 seconds behind') });
    expect(net.primary).toBe(old);
  });
  test('a lost answer does not hand over twice', async () => {
    const id = await create(3);
    const old = net.primary!;
    old.trouble = (command) => {
      if (command !== 'mongo hello' || net.primary === old) return undefined;
      old.trouble = undefined;
      throw new ConnectionLostError('cable');
    };
    const operation = switchOver(id);
    for (let i = 0; i < 3 && (await work(operation)).status !== 'succeeded'; i++) clock += 61_000;
    expect(old.set.term).toBe(2);
    expect(operations.get(operation).status).toBe('succeeded');
  });
});

describe('replacing a server', () => {
  test('that is gone, while another operation waits for it', async () => {
    const id = await create(3);
    await useNames(id);
    server(1).down = true;
    clusters.addRule({ id: 'r', clusterId: id, purpose: 'database', value: '198.51.100.7/32', note: '', resolved: ['198.51.100.7/32'], resolvedAt: null });
    expect((await work(plan(id, 'access'))).status).toBe('unknown');
    expect(() => planReplace(deps, id, nodeId(id, 1), place(4), true, 'me')).toThrow(/not finished/);
    worker.abandon(id);
    await ok(planReplace(deps, id, nodeId(id, 1), place(4), true, 'me'));
    expect(inSet()).toEqual([[2, true], [3, true], [4, true]]);
    expect(names('SRV')).toEqual([2, 3, 4].map((n) => `n${n}.shop.db.example.com`));
    expect(server(2).rules?.clients).toEqual(['10.0.0.7/32', '10.0.0.8/32', '198.51.100.7/32']);
    expect(await level(id)).toBe('high');
    // It comes back, and nobody lets it in.
    server(1).down = false;
    expect(net.primary).toBe(server(1).isPrimary ? undefined : net.primary);
    expect(server(2).rules?.clients).not.toContain('10.0.0.5/32');
  });

  test('that still works: three votes at every moment, and the old one is stopped', async () => {
    const id = await create(3);
    const votes: number[] = [];
    for (const s of net.servers) {
      s.trouble = () => {
        votes.push(inSet().filter(([, v]) => v).length);
        return undefined;
      };
    }
    expect(net.primary).toBe(server(1));
    await ok(planReplace(deps, id, nodeId(id, 1), place(4), false, 'me'));
    expect(Math.min(...votes)).toBe(3);
    expect(server(1).mongod.active).toBe('inactive');
    expect(server(1).rules?.clients).toEqual([]);
    expect(clusters.members(id).map((n) => n.number)).toEqual([2, 3, 4]);
    expect(clusters.clusterOnServer('s1')?.name).toBe('shop');
  });

  test('is refused while a second server has problems, and changes nothing', async () => {
    const id = await create(3);
    server(2).lag = 100;
    expect(await work(planReplace(deps, id, nodeId(id, 3), place(4), false, 'me'))).toMatchObject({ status: 'failed', error: expect.stringContaining('n2') });
    expect(inSet()).toEqual(ALL_VOTE);
    expect(server(4).changes).toEqual([]);
  });

  test('the only server can move to another one', async () => {
    const id = await create(1);
    await ok(planReplace(deps, id, nodeId(id, 1), place(2), false, 'me'));
    expect(inSet()).toEqual([[2, true]]);
    expect(net.primary).toBe(server(2));
    expect(server(1).mongod.active).toBe('inactive');
  });
});

describe('removing a server', () => {
  test('is refused when it would leave no majority', async () => {
    const id = await create(3);
    server(2).down = true;
    expect(await work(planRemove(deps, id, nodeId(id, 3), false, 'me'))).toMatchObject({ status: 'failed', error: expect.stringContaining('n2 does not answer') });
    expect(inSet()).toEqual(ALL_VOTE);
    expect(clusters.members(id)).toHaveLength(3);
  });
  test('works for a healthy one, and the rest is not called highly available', async () => {
    const id = await create(3);
    await ok(planRemove(deps, id, nodeId(id, 3), false, 'me'));
    expect(inSet()).toEqual([[1, true], [2, true]]);
    expect(await level(id)).toBe('copy');
  });
  test('when only the old one votes, the other gets its vote first', async () => {
    const id = await create(1);
    await ok(planGrow(deps, id, [place(2)], 'me'));
    await ok(planRemove(deps, id, nodeId(id, 1), false, 'me'));
    expect(inSet()).toEqual([[2, true]]);
    expect(await level(id)).toBe('single');
  });
  test('the last one cannot be removed', async () => {
    const id = await create(1);
    expect(() => planRemove(deps, id, nodeId(id, 1), false, 'me')).toThrow(/only server/);
  });
});

describe('recovery after the majority is lost', () => {
  const lost = async () => {
    const id = await create(3);
    server(1).down = server(2).down = true;
    return id;
  };
  const recover = (id: string) => plan(id, 'recover', { params: { survivor: nodeId(id, 3) } });
  test('dbpilot explains, and forces nothing by itself', async () => {
    const id = await lost();
    await monitor.measureAll();
    expect(monitor.health(id)).toMatchObject({ level: 'stopped', problem: expect.stringMatching(/2 of 3.*Bring back one/) });
    expect(server(3).replicaSet?.members).toHaveLength(3);
    server(2).down = false;
    expect(await level(id)).toBe('reduced');
  });
  test('is refused while another server answers', async () => {
    const id = await lost();
    server(2).down = false;
    server(2).mongod.active = 'failed';
    expect(await work(recover(id))).toMatchObject({ status: 'failed', error: expect.stringMatching(/db2 answers.*without losing data/) });
    expect(server(3).replicaSet?.members).toHaveLength(3);
    expect(server(3).rules?.clients).toEqual(['10.0.0.5/32', '10.0.0.6/32']);
  });
  test('locks the others out first, then goes on with the server that is left', async () => {
    const id = await lost();
    let rulesWhenForced: unknown;
    server(3).trouble = (command) => {
      if (command === 'mongo replSetReconfig') rulesWhenForced = server(3).rules?.clients;
      return undefined;
    };
    await ok(recover(id));
    expect(rulesWhenForced).toEqual([]);
    expect(server(3).replicaSet?.members).toEqual([expect.objectContaining({ _id: 2, votes: 1 })]);
    expect(server(3).isPrimary).toBe(true);
    expect(clusters.members(id).map((n) => n.number)).toEqual([3]);
    expect(await level(id)).toBe('single');
    server(3).trouble = undefined;
    await ok(planGrow(deps, id, [place(4)], 'me'));
    expect(server(3).replicaSet?.members.map((m) => m._id)).toEqual([2, 3]);
  });
  test('a database that works is never forced', async () => {
    const id = await create(3);
    server(1).down = true;
    expect((await work(recover(id))).status).toBe('failed');
    expect(inSet()).toEqual(ALL_VOTE);
  });
});

describe('alerts', () => {
  test('a server that stops, the failover, and its return come by email', async () => {
    const id = await create(3);
    new AlertStore(db).saveMail({
      host: 'smtp.example.com', port: 587, security: 'starttls', username: '', passwordSealed: null,
      sender: 'dbpilot@example.com', recipients: ['ops@example.com'],
    });
    const round = async () => {
      clock += MINUTE;
      await monitor.measureAll();
      await monitor.alertRound();
    };
    await round();
    await round();
    expect(mails).toEqual([]);
    server(1).down = true;
    await round();
    expect(mails.map((m) => m.subject)).toEqual(['dbpilot: 1 event']);
    expect(mails[0]?.text).toContain('shop: n2 became primary');
    await round();
    expect(mails[1]?.text).toMatch(/New problems:\n- shop: n1 does not answer/);
    server(1).down = false;
    await round();
    expect(mails[2]).toMatchObject({ subject: 'dbpilot: 1 solved' });
    expect(id).toBeTruthy();
  });
});

describe('failovers are noticed', () => {
  test('once, with the time that MongoDB says, also when nobody watched', async () => {
    const id = await create(3);
    await monitor.measureAll();
    expect(clusters.elections(id, 5).map((e) => e.primary)).toEqual(['n1']);
    server(1).down = true;
    clock += MINUTE;
    expect(net.primary).toBe(server(2));
    const at = clock;
    clock += 30 * MINUTE;
    await monitor.measureAll();
    await monitor.measureAll();
    expect(clusters.elections(id, 5).map((e) => [e.primary, e.at, e.seenAt])).toEqual([['n2', at, clock], ['n1', expect.any(Number), expect.any(Number)]]);
    expect(monitor.health(id)).toMatchObject({ level: 'reduced', problem: expect.stringContaining('n1') });
    server(1).down = false;
    expect(await level(id)).toBe('high');
    expect(monitor.health(id).members[0]).toMatchObject({ state: 'secondary', lagSeconds: 0 });
  });

  test('the record of the primary follows, also after an outage of Cloudflare', async () => {
    const id = await create(3);
    await useNames(id);
    const pointsTo = () => records.find((r) => r['name'] === 'primary.shop.db.example.com')?.['content'];
    expect(pointsTo()).toBe('203.0.113.1');
    server(1).down = true;
    cloudflareDown = true;
    await monitor.measureAll();
    expect(pointsTo()).toBe('203.0.113.1');
    expect(worker.isBusy(id)).toBe(false);
    cloudflareDown = false;
    await monitor.measureAll();
    expect(pointsTo()).toBe('203.0.113.2');
  });

  test('a delay is shown, and an unknown one is not zero', async () => {
    const id = await create(3);
    server(2).lag = 45;
    server(3).down = true;
    await monitor.measureAll();
    expect(monitor.health(id).members.map((m) => [m.state, m.lagSeconds])).toEqual([['primary', 0], ['secondary', 45], ['away', null]]);
    expect(monitor.health(id).members[1]?.metrics?.replicationLagSeconds).toBe(45);
  });
});

describe('patch updates', () => {
  const NEW = '8.0.41-18';
  beforeEach(() => {
    MONGODB_VERSIONS.push(NEW);
  });
  afterEach(() => {
    MONGODB_VERSIONS.splice(MONGODB_VERSIONS.indexOf(NEW), 1);
  });
  const running = () => net.servers.slice(0, 3).map((s) => s.running);

  test('secondaries first, one at a time, the primary last after it handed over', async () => {
    MONGODB_VERSIONS.pop();
    const id = await create(3);
    MONGODB_VERSIONS.push(NEW);
    expect(running()).toEqual(['8.0.40-17', '8.0.40-17', '8.0.40-17']);
    const old = net.primary!;
    const order: string[] = [];
    for (const s of net.servers) {
      s.trouble = (command) => {
        if (command === 'helper mongodb.configure') {
          order.push(s === net.primary ? 'primary' : s.address);
          // Never two servers away at once.
          expect(net.servers.slice(0, 3).filter((x) => x.running !== x.packages['percona-server-mongodb-server']?.replace('.noble', '')).length).toBeLessThanOrEqual(1);
        }
        return undefined;
      };
    }
    await ok(planUpdate(deps, id, NEW, 'me'));
    expect(running()).toEqual([NEW, NEW, NEW]);
    expect(order).toHaveLength(3);
    expect(order).not.toContain('primary');
    expect(order.at(-1)).toBe(old.address);
    expect(clusters.get(id).version).toBe(NEW);
    expect(inSet()).toEqual(ALL_VOTE);
  });

  test('stops at a server that does not come back, and the others stay on the old version', async () => {
    MONGODB_VERSIONS.pop();
    const id = await create(3);
    MONGODB_VERSIONS.push(NEW);
    const first = net.servers.slice(0, 3).find((s) => s !== net.primary)!;
    first.trouble = (command) => {
      if (command === 'helper mongodb.configure') first.lag = 500;
      return undefined;
    };
    const result = await work(planUpdate(deps, id, NEW, 'me'));
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('500 seconds behind') });
    expect(running().filter((v) => v === NEW)).toEqual([NEW]);
    expect(net.primary?.running).toBe('8.0.40-17');
    expect(clusters.get(id).version).toBe('8.0.40-17');
  });

  test('one server is updated too, and a lost connection at every command is safe', { timeout: 120_000 }, async () => {
    MONGODB_VERSIONS.pop();
    let id = await create(1);
    MONGODB_VERSIONS.push(NEW);
    let count = 0;
    const watch = (at: number, after: boolean) => {
      count = 0;
      for (const s of net.servers) {
        s.trouble = () => {
          if (count++ !== at) return undefined;
          const lose = () => { throw new ConnectionLostError('cable'); };
          return after ? lose : lose();
        };
      }
    };
    watch(-1, false);
    await ok(planUpdate(deps, id, NEW, 'me'));
    const total = count;
    expect(total).toBeGreaterThan(10);
    expect(running()[0]).toBe(NEW);
    const problems: unknown[] = [];
    for (let at = 0; at < total; at++) for (const after of [false, true]) {
      await close();
      open();
      MONGODB_VERSIONS.pop();
      id = await create(1);
      MONGODB_VERSIONS.push(NEW);
      const operation = planUpdate(deps, id, NEW, 'me');
      watch(at, after);
      for (let round = 0; round < 4 && (await work(operation)).status !== 'succeeded'; round++) clock += 61_000;
      const result = `${operations.get(operation).status} ${running()[0]} ${clusters.get(id).version}`;
      if (result !== `succeeded ${NEW} ${NEW}`) problems.push([at, after, result, operations.get(operation).error]);
    }
    expect(problems).toEqual([]);
  });

  test('starts by itself in its window, once, and says why when it cannot', async () => {
    MONGODB_VERSIONS.pop();
    const id = await create(3);
    MONGODB_VERSIONS.push(NEW);
    // Wednesday 16 December 2026, 00:00 UTC. The window is Wednesday 02:00.
    clusters.setMaintenance({ clusterId: id, weekday: 3, hour: 2, auto: true, allowDowntime: false, notBefore: null, lastRunAt: null });
    await monitor.measureAll();
    monitor.maintain();
    expect(operations.list(10).map((o) => o.type)).not.toContain('update');
    clock += 2 * 3_600_000 + 60_000;
    server(2).lag = 40;
    await monitor.measureAll();
    monitor.maintain();
    expect(new AlertStore(db).unsent(clock, 1)).toMatchObject([{ kind: 'event', text: expect.stringContaining('40 seconds behind') }]);
    server(2).lag = 0;
    await monitor.measureAll();
    monitor.maintain();
    expect(operations.list(10).map((o) => o.type)).not.toContain('update');
    clock += 7 * 24 * 3_600_000;
    await monitor.measureAll();
    monitor.maintain();
    const [update] = operations.list(10).filter((o) => o.type === 'update');
    expect(update).toMatchObject({ requestedBy: 'dbpilot' });
    await ok(update!.id);
    expect(running()).toEqual([NEW, NEW, NEW]);
  });

  test('only a newer tested version, and nothing while something else is unfinished', async () => {
    const id = await create(3);
    expect(clusters.get(id).version).toBe(NEW);
    expect(() => planUpdate(deps, id, NEW, 'me')).toThrow(/already runs 8.0.41-18/);
    expect(() => planUpdate(deps, id, '8.0.40-17', 'me')).toThrow(/older/);
    expect(() => planUpdate(deps, id, '9.0.1-1', 'me')).toThrow(/tested/);
  });
});
