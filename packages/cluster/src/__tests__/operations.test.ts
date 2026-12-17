import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectionLostError } from '@dbpilot/core';
import { AuditStore, ClusterStore, type Database, KeyRing, openDatabase, ServerStore, SqliteOperationStore } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type NewCluster, planCluster } from '../create.ts';
import { Monitor } from '../monitor.ts';
import { PLANS, buildSteps, type OperationType } from '../operations.ts';
import { secretContext } from '../tools.ts';
import { DatabaseNode } from '../node.ts';
import { FakeServer } from '../testing.ts';
import { type ClusterDeps, planOperation, STEP_KEYS, Worker } from '../worker.ts';

let dir: string;
let db: Database;
let keys: KeyRing;
let server: FakeServer;
let clusters: ClusterStore;
let operations: SqliteOperationStore;
let deps: ClusterDeps;
let worker: Worker;
let clock: number;
let cloudflare: FakeCloudflare;
let domains: Record<string, string[]>;
let logs: string[];

class FakeCloudflare {
  records: Record<string, unknown>[] = [];
  down = false;
  #next = 1;
  fetch = (async (url: string, init: RequestInit) => {
    if (this.down) throw new Error('network');
    const { pathname } = new URL(url);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const id = pathname.split('/')[6];
    if (init.method === 'POST') this.records.push({ ...body, id: `r${this.#next++}` });
    if (init.method === 'PUT') this.records = this.records.map((r) => (r['id'] === id ? { ...body, id } : r));
    if (init.method === 'DELETE') this.records = this.records.filter((r) => r['id'] !== id);
    return Response.json({ success: true, result: init.method === 'GET' ? this.records : {}, result_info: { total_pages: 1 } });
  }) as typeof fetch;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-ops-'));
  db = openDatabase(join(dir, 'state'));
  keys = KeyRing.open(db, join(dir, 'master.key'));
  server = new FakeServer();
  clusters = new ClusterStore(db);
  operations = new SqliteOperationStore(db);
  cloudflare = new FakeCloudflare();
  domains = {};
  logs = [];
  clock = Date.UTC(2026, 11, 16);
  mkdirSync(join(dir, 'imports'));
  writeFileSync(join(dir, 'key'), 'ssh key', { mode: 0o600 });
  new ServerStore(db).add({
    id: 's1', name: 'db1', host: '10.0.0.5', port: 22, username: 'dbpilot', keyPath: join(dir, 'key'), keySealed: null, hostKey: 'x',
  });
  deps = {
    db, keys, now: () => clock, fetch: cloudflare.fetch, importsDir: join(dir, 'imports'),
    openSsh: server.openSsh, connectMongo: server.connectMongo, wait: server.wait,
    helperFile: () => FakeServer.HELPER,
    resolve: async (name) => {
      const found = domains[name];
      if (!found) throw new Error('no answer');
      return found;
    },
    log: (message) => logs.push(message),
  };
  worker = new Worker(deps);
});
afterEach(async () => {
  await worker.stop();
  db.close();
  rmSync(dir, { recursive: true });
});

const INPUT: NewCluster = { name: 'shop', serverId: 's1', address: '10.0.0.5', publicAddress: '10.0.0.5', maxConnections: 1000 };
const settled = (id: string) => expect.poll(() => {
  const { status } = operations.get(id);
  return status === 'planned' || status === 'running' ? status : 'settled';
}, { interval: 2, timeout: 5000 }).toBe('settled');
const work = async (id: string) => {
  worker.wake();
  await settled(id);
  return operations.get(id);
};
const create = async () => {
  const { id, operationId } = planCluster(deps, INPUT, 'me');
  expect(await work(operationId)).toMatchObject({ status: 'succeeded', error: null });
  return id;
};
const start = (id: string, type: OperationType, params = {}, secret?: string) =>
  work(planOperation(deps, id, type, 'me', () => ({ params, ...(secret !== undefined && { secret }) })));
const addRule = (clusterId: string, value: string, resolved = [value], domain = false) =>
  clusters.addRule({ id: value, clusterId, purpose: 'database', value, note: '', resolved, resolvedAt: domain ? 'x' : null });

test('the listed step keys are the real ones', async () => {
  const id = await create();
  clusters.addUser({ clusterId: id, username: 'app', database: 'shop', role: 'read' });
  const member = clusters.members(id)[0]!.id;
  const node = new DatabaseNode(new ServerStore(db).get('s1'), deps);
  for (const type of Object.keys(PLANS) as OperationType[]) for (const lastBackup of [true, false]) {
    const steps = buildSteps(type, {
      ...deps, operationId: 'x', cluster: clusters.get(id), open: () => node, secret: 'p', secrets: [],
      params: { username: 'app', zone: 'z', to: 'a', from: 'b', file: 'c', sourceId: id, lastBackup, version: '8.0.40-17', ...(type === 'switchover' && { from: member }), leaving: member, survivor: member },
    });
    expect([type, steps.map((s) => s.key)]).toEqual([type, STEP_KEYS[type]]);
  }
});

describe('create', () => {
  test('builds a database with login, TLS and a closed firewall', async () => {
    const id = await create();
    expect(clusters.get(id).status).toBe('ready');
    expect(server.changes).toEqual(['system.prepare', 'mongodb.install', 'firewall.apply', 'mongodb.configure']);
    expect(server.rules).toEqual({ ssh: { port: 22, from: ['10.0.0.1/32'] }, clients: [] });
    expect(server.replicaSet?.members).toEqual([{ _id: 0, host: '10.0.0.5:27017' }]);
    expect([...server.users.keys()]).toEqual(['dbpilot-admin', 'dbpilot-monitor']);
    expect(new AuditStore(db).list({ limit: 1 })[0]).toMatchObject({ actor: 'me', action: 'operation.create', target: 'shop', result: 'ok' });
  });

  test('takes full sudo away, after the helper has its own permission', async () => {
    await create();
    expect([...server.files.keys()].filter((f) => f.startsWith('/etc/sudoers'))).toEqual(['/etc/sudoers.d/dbpilot-helper']);
    expect(String(server.files.get('/etc/sudoers.d/dbpilot-helper')))
      .toBe('dbpilot ALL=(root) NOPASSWD: /usr/local/sbin/dbpilot-helper ""\n');
  });

  test('a server that is not suitable is not changed', async () => {
    server.facts['uname -r'] = '7.0.0-1021-aws\n';
    const { operationId, id } = planCluster(deps, INPUT, 'me');
    const result = await work(operationId);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('MongoDB can crash on kernel 7.0.0');
    expect(server.files.size).toBe(1);
    server.facts['uname -r'] = '6.8.0-50-generic\n';
    worker.resume(operationId);
    expect((await work(operationId)).status).toBe('succeeded');
    expect(clusters.get(id).status).toBe('ready');
  });

  test('nothing secret is stored readable', async () => {
    await create();
    const secrets = [...server.users.values()].map((u) => u.password);
    secrets.push(/PRIVATE KEY-----\n(\S{30})/.exec(String(server.configured['certificate']))?.[1] ?? 'missing');
    expect(secrets).not.toContain('missing');
    db.pragma('wal_checkpoint(TRUNCATE)');
    for (const file of readdirSync(join(dir, 'state'))) {
      const text = readFileSync(join(dir, 'state', file), 'latin1');
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
  });

  /** The gate of the operation engine, for the real steps: cut the connection at every single command. */
  test('survives a lost connection before and after every command', { timeout: 60_000 }, async () => {
    let total = 0;
    server.trouble = () => { total++; return undefined; };
    await create();
    expect(total).toBeGreaterThan(40);
    for (let at = 0; at < total; at++) {
      for (const moment of ['before', 'after'] as const) {
        await worker.stop();
        db.close();
        rmSync(join(dir, 'state'), { recursive: true });
        db = openDatabase(join(dir, 'state'));
        rmSync(join(dir, 'master.key'));
        keys = KeyRing.open(db, join(dir, 'master.key'));
        new ServerStore(db).add({
          id: 's1', name: 'db1', host: 'h', port: 22, username: 'dbpilot', keyPath: join(dir, 'key'), keySealed: null, hostKey: 'x',
        });
        clusters = new ClusterStore(db);
        operations = new SqliteOperationStore(db);
        server = new FakeServer();
        deps = { ...deps, db, keys, openSsh: server.openSsh, connectMongo: server.connectMongo, wait: server.wait };
        worker = new Worker(deps);
        let where = '';
        server.trouble = (command, index) => {
          if (index !== at) return undefined;
          where = `${moment} ${index} ${command}`;
          const lose = () => { throw new ConnectionLostError('cable'); };
          return moment === 'before' ? lose() : lose;
        };
        const { id, operationId } = planCluster(deps, INPUT, 'me');
        for (let round = 0; round < 5 && operations.get(operationId).status !== 'succeeded'; round++) {
          const { status, error } = await work(operationId);
          expect([where, status, error].join(': ')).toMatch(/: (succeeded|unknown|failed): /);
          if (status === 'failed') worker.resume(operationId);
          await server.wait(60_000);
          clock += 61_000;
        }
        expect([where, operations.get(operationId).status]).toEqual([where, 'succeeded']);
        expect(clusters.get(id).status).toBe('ready');
        expect([where, server.changes.filter((c) => c === 'mongodb.install').length]).toEqual([where, 1]);
        expect(server.files.has('/etc/sudoers.d/dbpilot-lab')).toBe(false);
        expect(server.saved).toEqual(server.rules);
      }
    }
  });

  test('work that is still running on the server is waited for, not repeated', async () => {
    server.trouble = (command) => {
      if (command !== 'helper mongodb.install') return undefined;
      server.trouble = undefined;
      server.busy = true;
      throw new ConnectionLostError('cable');
    };
    const { operationId } = planCluster(deps, INPUT, 'me');
    expect((await work(operationId)).status).toBe('unknown');
    for (let i = 0; i < 2; i++) {
      clock += 61_000;
      worker.wake();
      await expect.poll(() => operations.get(operationId)).toMatchObject({ status: 'unknown', error: expect.stringContaining('still running') });
    }
    expect(server.changes).not.toContain('mongodb.install');
    server.busy = false;
    clock += 61_000;
    worker.wake();
    await expect.poll(() => operations.get(operationId).status).toBe('succeeded');
  });

  test('a stopped controller continues at its next start', async () => {
    let reached = () => {};
    const installing = new Promise<void>((done) => { reached = done; });
    const original = server.openSsh;
    let hang = true;
    deps.openSsh = async (...args) => {
      const session = await original(...args);
      let cut: (e: Error) => void = () => {};
      return {
        ...session,
        exec: (command, options) => {
          if (hang && String(options.stdin).includes('mongodb.install')) {
            reached();
            return new Promise((_, reject) => { cut = reject; });
          }
          return session.exec(command, options);
        },
        close: () => { cut(new ConnectionLostError('closed')); session.close(); },
      };
    };
    const { operationId } = planCluster(deps, INPUT, 'me');
    worker.wake();
    await installing;
    await worker.stop();
    expect(operations.get(operationId).status).toBe('unknown');
    hang = false;
    worker = new Worker(deps);
    worker.start();
    await settled(operationId);
    expect(operations.get(operationId).status).toBe('succeeded');
  });
});

describe('access', () => {
  test('allows and removes clients', async () => {
    const id = await create();
    addRule(id, '203.0.113.7/32');
    expect((await start(id, 'access')).status).toBe('succeeded');
    expect(server.rules?.clients).toEqual(['203.0.113.7/32']);
    expect(clusters.rules(id)[0]?.state).toBe('ready');
    clusters.markRuleDeleting(id, '203.0.113.7/32');
    await start(id, 'access');
    expect(server.rules?.clients).toEqual([]);
    expect(clusters.rules(id)).toEqual([]);
  });

  test('rules that lock dbpilot out are undone and reported', async () => {
    const id = await create();
    const before = server.saved;
    server.facts['printenv SSH_CONNECTION'] = '10.0.0.99 50000 10.0.0.5 22\n';
    addRule(id, '203.0.113.7/32');
    const result = await start(id, 'access');
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('undo themselves') });
    await server.wait(60_000);
    expect(server.rules).toEqual(before);
    server.facts['printenv SSH_CONNECTION'] = '10.0.0.1 50000 10.0.0.5 22\n';
    worker.resume(result.id);
    expect((await work(result.id)).status).toBe('succeeded');
  });

  test('the lock-out test proves that the server returns', async () => {
    const id = await create();
    const saved = server.saved;
    expect((await start(id, 'firewall-test')).status).toBe('succeeded');
    expect(server.rules).toEqual(saved);
  });

  test('the lock-out test fails when the firewall does not block', async () => {
    const id = await create();
    const wait = server.wait;
    const open = server.openSsh;
    deps.openSsh = async (...args) => {
      const { rules } = server;
      server.rules = null;
      try { return await open(...args); } finally { server.rules = rules; }
    };
    deps.wait = wait;
    expect((await start(id, 'firewall-test')).error).toContain('did not block');
  });
});

describe('users', () => {
  const PASSWORD = 'a-password-for-the-app-1234';
  test('save, rotate and delete', async () => {
    const id = await create();
    clusters.addUser({ clusterId: id, username: 'app', database: 'shop', role: 'readWrite' });
    const first = await start(id, 'save-user', { username: 'app' }, PASSWORD);
    expect(first.status).toBe('succeeded');
    expect(server.users.get('app')).toEqual({ password: PASSWORD, roles: [{ role: 'readWrite', db: 'shop' }] });
    expect(clusters.user(id, 'app').state).toBe('ready');
    expect(operations.input(first.id).secretSealed).toBeNull();
    await start(id, 'save-user', { username: 'app' }, 'another-password-1234567');
    expect(server.users.get('app')?.password).toBe('another-password-1234567');
    await start(id, 'delete-user', { username: 'app' });
    expect(server.users.has('app')).toBe(false);
    expect(clusters.users(id)).toEqual([]);
  });

  test('a password in an error of MongoDB is hidden', async () => {
    const id = await create();
    clusters.addUser({ clusterId: id, username: 'app', database: 'shop', role: 'read' });
    server.trouble = (command) => {
      if (command === 'mongo createUser') throw new Error(`bad value ${PASSWORD}`);
      return undefined;
    };
    const result = await start(id, 'save-user', { username: 'app' }, PASSWORD);
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('[hidden]') });
    expect(result.error).not.toContain(PASSWORD);
  });

  test('an operation whose user is gone fails with a reason, instead of waiting forever', async () => {
    const id = await create();
    const result = await start(id, 'save-user', { username: 'nobody' }, PASSWORD);
    expect(result).toMatchObject({ status: 'failed', error: 'This database user does not exist' });
  });
});

test('a renewed certificate is used without a restart', async () => {
  const id = await create();
  const old = clusters.members(id)[0]!;
  clock += 340 * 86_400_000;
  const result = await start(id, 'certificate', { previousCertificates: [old.certificate] });
  expect(result.status).toBe('succeeded');
  const { certificate, certificateExpiresAt } = clusters.members(id)[0]!;
  expect(certificate).not.toBe(old.certificate);
  expect(certificateExpiresAt).toBeGreaterThan(old.certificateExpiresAt);
  expect(server.certificate.replace(/\s/g, '')).toBe(certificate.replace(/\s/g, ''));
});

describe('dns', () => {
  const setUp = async () => {
    const id = await create();
    clusters.saveDns({ zone: 'example.com', zoneId: 'f'.repeat(32), tokenSealed: keys.seal('cf-token', secretContext.dns) });
    return id;
  };
  const publish = (id: string) => start(id, 'dns', { zone: 'example.com', previousCertificates: [clusters.members(id)[0]!.certificate] });

  test('publishes names, and removes only its own records with the database', async () => {
    const id = await setUp();
    const foreign = { id: 'x', type: 'A', name: 'www.example.com', content: '1.1.1.1', comment: null };
    cloudflare.records.push(foreign);
    expect((await publish(id)).error).toBeNull();
    expect(cloudflare.records.slice(1).map((r) => `${r['type']} ${r['name']}`)).toEqual([
      'A n1.shop.db.example.com', 'A primary.shop.db.example.com',
      'SRV _mongodb._tcp.shop.db.example.com', 'TXT shop.db.example.com',
    ]);
    expect(cloudflare.records.slice(1).every((r) => r['proxied'] !== true)).toBe(true);
    expect(server.replicaSet?.members[0]?.host).toBe('n1.shop.db.example.com:27017');
    expect(clusters.get(id).zone).toBe('example.com');
    expect((await start(id, 'delete')).error).toBeNull();
    expect(cloudflare.records).toEqual([foreign]);
  });

  test('a name of somebody else is not replaced', async () => {
    const id = await setUp();
    cloudflare.records.push({ id: 'x', type: 'CNAME', name: 'n1.shop.db.example.com', content: 'a', comment: 'mine' });
    expect(await publish(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('did not create') });
    expect(cloudflare.records).toHaveLength(1);
    expect(server.replicaSet?.members[0]?.host).toBe('10.0.0.5:27017');
  });

  test('an outage of Cloudflare is waited for', async () => {
    const id = await setUp();
    cloudflare.down = true;
    const result = await publish(id);
    expect(result.status).toBe('unknown');
    cloudflare.down = false;
    clock += 61_000;
    worker.wake();
    await expect.poll(() => operations.get(result.id).status).toBe('succeeded');
  });
});

describe('import', () => {
  const PARAMS = { file: 'old.archive', from: 'old', to: 'shop', bytes: 7, gzip: false };
  beforeEach(() => writeFileSync(join(dir, 'imports', 'old.archive'), 'archive'));

  test('restores into an empty database with a limited user, then removes the user', async () => {
    const id = await create();
    let roles: unknown;
    server.trouble = (command) => {
      if (command === 'helper mongodb.import') roles = server.users.get('dbpilot-import')?.roles;
      return undefined;
    };
    expect((await start(id, 'import', PARAMS)).error).toBeNull();
    expect(server.imported).toBe('archive');
    expect(roles).toEqual([{ role: 'readWrite', db: 'shop' }, { role: 'dbAdmin', db: 'shop' }]);
    expect(server.users.has('dbpilot-import')).toBe(false);
  });

  test('a database with data is refused and stays', async () => {
    const id = await create();
    server.databases.set('shop', [{ name: 'orders' }]);
    expect((await start(id, 'import', PARAMS)).error).toContain('already has data');
    expect(server.databases.get('shop')).toHaveLength(1);
  });

  test('an interrupted import starts again from an empty database', async () => {
    const id = await create();
    server.trouble = (command) => {
      if (command !== 'helper mongodb.import') return undefined;
      server.trouble = undefined;
      server.databases.set('shop', [{ name: 'half' }]);
      throw new ConnectionLostError('cable');
    };
    const result = await start(id, 'import', PARAMS);
    expect(result.status).toBe('unknown');
    clock += 61_000;
    worker.wake();
    await expect.poll(() => operations.get(result.id).status).toBe('succeeded');
    expect(server.databases.get('shop')).toEqual([{ name: 'orders' }]);
  });

  test('a database that is not in the file is an error, also when continued', async () => {
    const id = await create();
    const result = await start(id, 'import', { ...PARAMS, from: 'typo' });
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('no data of a database named typo') });
    worker.resume(result.id);
    expect((await work(result.id)).status).toBe('failed');
    expect(server.users.has('dbpilot-import')).toBe(false);
  });

  test('a changed file is refused', async () => {
    const id = await create();
    writeFileSync(join(dir, 'imports', 'old.archive'), 'other archive');
    expect((await start(id, 'import', PARAMS)).error).toContain('The file changed');
  });
});

describe('delete', () => {
  test('stops MongoDB, closes the firewall and keeps the data', async () => {
    const id = await create();
    server.databases.set('shop', [{ name: 'orders' }]);
    addRule(id, '203.0.113.7/32');
    await start(id, 'access');
    expect((await start(id, 'delete')).error).toBeNull();
    expect(server.mongod.active).toBe('inactive');
    expect(server.rules?.clients).toEqual([]);
    expect(server.databases.has('shop')).toBe(true);
    expect(clusters.list()).toEqual([]);
  });

  test('works after a creation that failed at the start', async () => {
    server.facts['uname -r'] = '7.0.0-1-aws\n';
    const { id, operationId } = planCluster(deps, INPUT, 'me');
    await work(operationId);
    expect((await start(id, 'delete')).error).toBeNull();
    expect(clusters.get(id).status).toBe('deleted');
  });

  test('forget needs no server', async () => {
    const id = await create();
    server.down = true;
    expect((await start(id, 'forget')).error).toBeNull();
    expect(clusters.get(id).status).toBe('deleted');
  });

  test('records in another zone than the settings are not left behind silently', async () => {
    const id = await create();
    const save = (zone: string) =>
      clusters.saveDns({ zone, zoneId: 'f'.repeat(32), tokenSealed: keys.seal('cf-token', secretContext.dns) });
    save('example.com');
    await start(id, 'dns', { zone: 'example.com', previousCertificates: [clusters.members(id)[0]!.certificate] });
    save('other.com');
    expect((await start(id, 'delete')).error).toContain('another zone');
  });

  test('an unreachable server is waited for', async () => {
    const id = await create();
    server.down = true;
    expect((await start(id, 'delete')).status).toBe('unknown');
    server.down = false;
    clock += 61_000;
    worker.wake();
    await expect.poll(() => clusters.get(id).status).toBe('deleted');
  });
});

describe('one at a time', () => {
  test('a second operation is refused while one is unfinished', async () => {
    const { id } = planCluster(deps, INPUT, 'me');
    expect(() => planOperation(deps, id, 'delete', 'me')).toThrow(/not finished/);
  });

  test('an old failed operation cannot run after a newer one', async () => {
    const id = await create();
    server.trouble = (command) => {
      if (command === 'helper firewall.apply') throw new Error('broken');
      return undefined;
    };
    const old = await start(id, 'access');
    expect(old.status).toBe('failed');
    server.trouble = undefined;
    await start(id, 'access');
    expect(() => worker.resume(old.id)).toThrow(/newer operation/);
  });
});

describe('regular work', () => {
  let monitor: Monitor;
  beforeEach(() => { monitor = new Monitor(deps, worker); });

  test('measures, and says when it cannot', async () => {
    const id = await create();
    expect(monitor.health(id)).toMatchObject({ metrics: null, problem: null, level: 'unknown' });
    await monitor.measureAll();
    expect(monitor.health(id)).toMatchObject({
      problem: null,
      metrics: {
        role: 'primary', cpuPercent: null, memoryUsedPercent: 25, diskUsedPercent: 25, diskFreeBytes: 750_000,
        connections: 20, connectionLimit: 1000, cacheUsedPercent: 25, oplogWindowSeconds: 7200, replicationLagSeconds: null,
      },
    });
    server.down = true;
    await monitor.measureAll();
    expect(monitor.health(id).problem).toContain('timed out');
    expect(monitor.health(id).metrics?.at).toBe(clock);
  });

  test('follows a domain, and keeps its last addresses when DNS fails', async () => {
    const id = await create();
    addRule(id, 'app.example.com', ['203.0.113.1/32'], true);
    await start(id, 'access');
    await monitor.followDomains();
    expect(server.rules?.clients).toEqual(['203.0.113.1/32']);
    expect(logs.join()).toContain('app.example.com');
    domains['app.example.com'] = ['203.0.113.2', '203.0.113.1'];
    await monitor.followDomains();
    await expect.poll(() => server.saved?.clients).toEqual(['203.0.113.1/32', '203.0.113.2/32']);
    domains['app.example.com'] = [];
    await monitor.followDomains();
    expect(clusters.rules(id)[0]?.resolved).toHaveLength(2);
  });

  test('renews 30 days before the end, and not again and again', async () => {
    const id = await create();
    const { certificate } = clusters.members(id)[0]!;
    clock += 334 * 86_400_000;
    monitor.renewCertificates();
    expect(operations.latest(id)?.type).toBe('create');
    clock += 2 * 86_400_000;
    server.trouble = (command) => {
      if (command === 'helper mongodb.configure') throw new Error('broken');
      return undefined;
    };
    monitor.renewCertificates();
    const first = operations.latest(id);
    expect(first).toMatchObject({ type: 'certificate', requestedBy: 'dbpilot' });
    await settled(first?.id ?? '');
    monitor.renewCertificates();
    expect(operations.latest(id)?.id).toBe(first?.id);
    server.trouble = undefined;
    clock += 86_400_000;
    monitor.renewCertificates();
    await settled(operations.latest(id)?.id ?? '');
    expect(operations.latest(id)).toMatchObject({ status: 'succeeded', error: null });
    expect(clusters.members(id)[0]!.certificate).not.toBe(certificate);
  });
});
