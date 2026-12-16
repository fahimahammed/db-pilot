import { createHash, X509Certificate } from 'node:crypto';
import type { Readable } from 'node:stream';
import { type FakeBucket, writeBackup, writeOplog } from '@dbpilot/backup/testing';
import { ConnectionLostError, type RemoteSession } from '@dbpilot/core';
import { LoginRefusedError, type ConnectMongo } from './mongo.ts';
import { HELPER, type OpenSsh } from './node.ts';

const FACTS: Record<string, string> = {
  'cat /etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n',
  'uname -m': 'x86_64\n',
  'uname -r': '6.8.0-50-generic\n',
  'ls -1 /boot': 'vmlinuz-6.8.0-50-generic\n',
  'grep -c -w avx /proc/cpuinfo': '2\n',
  'cat /proc/meminfo': 'MemTotal: 4194304 kB\n',
  'df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib':
    'h\n/dev/vdb1 xfs 51200M 10240M 40960M 20% /var/lib\n',
  'timedatectl show -p NTPSynchronized --value': 'yes\n',
  'printenv SSH_CONNECTION': '10.0.0.1 50000 10.0.0.5 22\n',
};
const LAB = '/etc/sudoers.d/dbpilot-lab';
const SUDOERS = '/etc/sudoers.d/dbpilot-helper';
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
type Rules = { ssh: { from: string[] }; clients: string[] };
type Doc = Record<string, unknown>;
type State = Pick<FakeServer, 'users' | 'databases'>;
/** What the fake PBM stored: the data at each moment that a test can restore. */
const history = new WeakMap<FakeBucket, { at: number; state: State }[]>();
const codeError = (codeName: string, message = codeName) => Object.assign(new Error(message), { codeName });

/**
 * For tests only. A database server that behaves like a real one with the real helper, as far as
 * the controller can see. It is not MongoDB and not Linux: those are tested on a VPS.
 */
export class FakeServer {
  static readonly HELPER = Buffer.from('helper program');
  facts = { ...FACTS };
  files = new Map<string, string | Uint8Array>([[LAB, 'full sudo']]);
  receipts: Record<string, Doc> = {};
  /** Every finished change, in order. */
  changes: string[] = [];
  packages: Record<string, string> = {};
  mongod = { active: 'inactive', enabled: 'disabled' };
  rules: Rules | null = null;
  saved: Rules | null = null;
  pending: { id: string; sha: string; rules: Rules } | null = null;
  configured: Doc = {};
  certificate = '';
  replicaSet: { _id: string; version: number; members: { _id: number; host: string }[] } | null = null;
  users = new Map<string, { password: string; roles: Doc[] }>();
  databases = new Map<string, Doc[]>();
  imported = '';
  busy = false;
  down = false;
  /** The storage that PBM on this server can reach. */
  storage: FakeBucket | undefined;
  backupArgs: { password: string; archive: boolean; storage: Doc } | null = null;
  agent = { active: 'inactive', enabled: 'disabled' };
  roles = new Map<string, Doc>();
  now: () => number = Date.now;
  /** What PBM says in place of doing its work. */
  pbmError = '';
  /** Called before each command. Throw to lose the connection before it, or return a function to lose it after. */
  trouble: ((command: string, index: number) => (() => void) | undefined) | undefined;
  #count = 0;

  /** The firewall refuses new SSH connections of the controller. */
  get locksOut(): boolean {
    return this.rules !== null && !this.rules.ssh.from.includes('10.0.0.1/32');
  }

  openSsh: OpenSsh = async (): Promise<RemoteSession> => {
    if (this.down) throw new Error('Cannot connect: timed out');
    if (this.locksOut) throw new Error('Cannot connect: timed out');
    let open = true;
    return {
      exec: async (command, { stdin }) => {
        if (!open) throw new ConnectionLostError('closed');
        const input = await readAll(stdin);
        const request = command === `sudo -n ${HELPER}` ? (JSON.parse(String(input).split('\n')[0] ?? '') as { op: string }) : undefined;
        const after = this.trouble?.(request ? `helper ${request.op}` : command, this.#count++);
        const result = this.#exec(command, input);
        after?.();
        return result;
      },
      forward: async () => ({ port: 1, close() {} }),
      close: () => { open = false; },
    };
  };

  /** Time passes. New firewall rules that nobody confirmed are undone. */
  wait = async (ms: number): Promise<void> => {
    if (ms >= 60_000 && this.pending) {
      this.rules = this.saved;
      this.pending = null;
    }
  };

  /** Saves the data of this moment, and the oplog since `from`, as PBM does every minute. */
  archive(from: number, to: number): void {
    if (!this.storage || !this.backupArgs) throw new Error('This server has no backup storage');
    const saved = history.get(this.storage) ?? [];
    saved.push({ at: to, state: structuredClone({ users: this.users, databases: this.databases }) });
    history.set(this.storage, saved);
    writeOplog(this.storage, String(this.backupArgs.storage['prefix']), this.replicaSet?._id ?? '', from, to);
  }

  #exec(command: string, input: Buffer): { code: number; stdout: string; stderr: string } {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const no = (code = 1) => ({ code, stdout: '', stderr: 'a password is required' });
    const fact = this.facts[command];
    if (fact !== undefined) return ok(fact);
    const full = this.files.has(LAB);
    const helperAllowed = full || this.files.has(SUDOERS);
    if (command === 'command -v mongod') return this.packages['percona-server-mongodb-server'] ? ok() : no();
    if (command === `test -x ${HELPER}`) return this.files.has(HELPER) ? ok() : no();
    if (command === `sha256sum ${HELPER}`) {
      const file = this.files.get(HELPER);
      return file ? ok(`${hash(file)}  ${HELPER}\n`) : no();
    }
    if (command.startsWith('cat /proc/stat')) return ok(HOST_SAMPLE);
    if (command === `sudo -n ${HELPER}`) {
      return helperAllowed && this.files.has(HELPER) ? ok(JSON.stringify(this.#helper(input))) : no();
    }
    if (command === `sudo -n -l ${HELPER}`) return helperAllowed ? ok() : no();
    if (!full) return no();
    const [tool = '', ...args] = command.replace(/^sudo -n /, '').replace(/ > \/dev\/null$/, '').split(' ');
    const last = args.at(-1) ?? '';
    switch (tool) {
      case 'true': case 'chown': case 'chmod': case 'visudo': return ok();
      case 'test': return this.files.has(last) ? ok() : no();
      case 'tee': this.files.set(last, input); return ok();
      case 'mv': this.files.set(last, this.files.get(args[1] ?? '') ?? ''); this.files.delete(args[1] ?? ''); return ok();
      case 'rm': this.files.delete(last); return ok();
    }
    throw new Error(`The fake server does not know: ${command}`);
  }

  #helper(input: Buffer): Doc {
    const end = input.indexOf('\n');
    const { operationId: id, op, args } = JSON.parse(input.subarray(0, end).toString()) as { operationId: string; op: string; args: Doc };
    const sha = hash(JSON.stringify(args));
    const fail = (error: string) => ({ protocol: 1, ok: false, error });
    const done = (name = op, receipt: Doc = { operationId: id, argsSha256: sha }) => {
      this.receipts[name] = receipt;
      this.changes.push(name);
      return { protocol: 1, ok: true };
    };
    if (op === 'status') {
      return {
        protocol: 1, ok: true,
        result: {
          busy: this.busy, kernel: '6.8.0', packages: this.packages, mongod: this.mongod, backup: this.agent, receipts: this.receipts,
          firewall: { loaded: this.rules !== null, rollbackPending: this.pending !== null },
        },
      };
    }
    if (this.busy) return fail('another operation is still running on this server');
    const old = this.receipts[op];
    if (old?.['operationId'] === id && old['argsSha256'] !== sha) return fail('this operation was already done with different content');
    switch (op) {
      case 'system.prepare': return done();
      case 'mongodb.install':
        this.packages['percona-server-mongodb-server'] = `${String(args['version'])}.noble`;
        return done();
      case 'firewall.apply': {
        const rules = args as unknown as Rules;
        this.pending = { id, sha, rules };
        this.rules = rules;
        return { protocol: 1, ok: true };
      }
      case 'firewall.confirm':
        if (this.pending?.id !== id) return fail('this operation has no new rules to confirm');
        this.saved = this.pending.rules;
        this.pending = null;
        return done('firewall.apply', { operationId: id, argsSha256: hash(JSON.stringify(this.saved)) });
      case 'mongodb.configure': {
        if (!this.saved) return fail('the firewall is not active');
        const restarts = this.configured['maxConnections'] !== args['maxConnections'] || this.mongod.active !== 'active';
        this.configured = args;
        this.mongod = { active: 'active', enabled: 'enabled' };
        if (restarts) this.certificate = new X509Certificate(String(args['certificate'])).toString();
        return done();
      }
      case 'mongodb.retire':
        this.mongod = { active: 'inactive', enabled: 'disabled' };
        this.agent = { active: 'inactive', enabled: 'disabled' };
        this.backupArgs = null;
        return done();
      case 'backup.install':
        this.packages['percona-backup-mongodb'] = `${String(args['version'])}-1.noble`;
        return done();
      case 'backup.connect': {
        const wanted = args as unknown as NonNullable<FakeServer['backupArgs']>;
        if (this.users.get('dbpilot-backup')?.password !== wanted.password) return fail('PBM cannot log in');
        if (!this.packages['percona-backup-mongodb']) return fail('PBM is not installed');
        this.backupArgs = wanted;
        this.agent = { active: 'active', enabled: 'enabled' };
        return done();
      }
      case 'backup.run': {
        if (this.pbmError) return fail(this.pbmError);
        if (!this.backupArgs || !this.storage) return fail('this server has no backup storage');
        const at = Math.floor(this.now() / 1000);
        const name = writeBackup(this.storage, String(this.backupArgs.storage['prefix']), this.replicaSet?._id ?? '', at);
        this.archive(at, at + 60);
        return done(op, { operationId: id, argsSha256: sha, result: name });
      }
      case 'backup.restore': {
        if (this.pbmError) {
          this.mongod.active = 'inactive';
          return fail(this.pbmError);
        }
        if (!this.backupArgs || !this.storage) return fail('this server has no backup storage');
        if (args['to'] !== this.replicaSet?._id) return fail('the replica set has another name');
        const wanted = Date.parse(args['time'] ? `${String(args['time'])}Z` : String(args['backup'])) / 1000;
        const found = (history.get(this.storage) ?? []).filter((h) => h.at <= wanted + (args['backup'] ? 60 : 0)).at(-1);
        if (!found) return fail('no base snapshot found');
        Object.assign(this, structuredClone(found.state));
        this.databases.set('admin', [{ name: 'pbmConfig' }, { name: 'pbmBackups' }, { name: 'system.users' }]);
        this.backupArgs = null;
        this.agent = { active: 'inactive', enabled: 'disabled' };
        return done(op, { operationId: id, argsSha256: sha, result: '2026-12-16T09:00:00.1Z' });
      }
      case 'mongodb.import': {
        const body = input.subarray(end + 1);
        if (body.length !== args['bytes']) return fail('only a part of the archive arrived');
        this.imported = String(body);
        // Like mongorestore, it says nothing when the archive has no such database.
        if (args['from'] === 'old') this.databases.set(String(args['to']), [{ name: 'orders' }]);
        return done();
      }
    }
    return fail('unknown operation');
  }

  connectMongo: ConnectMongo = async ({ login }) => {
    if (this.mongod.active !== 'active') throw new ConnectionLostError('MongoDB does not answer');
    if (login && this.users.get(login.username)?.password !== login.password) throw new LoginRefusedError('refused');
    return {
      command: async (database, command) => {
        this.trouble?.(`mongo ${Object.keys(command)[0]}`, this.#count++);
        return this.#command(database, command, login !== null);
      },
      shownCertificate: async () => this.certificate,
      close: async () => {},
    };
  };

  #command(database: string, command: Doc, loggedIn: boolean): Doc {
    const name = Object.keys(command)[0] ?? '';
    const value = command[name];
    if (name === 'hello') {
      return this.replicaSet ? { setName: this.replicaSet._id, isWritablePrimary: true } : { isreplicaset: true };
    }
    const localhostException = this.users.size === 0 && ['replSetInitiate', 'createUser'].includes(name);
    if (!loggedIn && !localhostException) throw codeError('Unauthorized');
    const cursor = (firstBatch: unknown[]) => ({ cursor: { firstBatch } });
    switch (name) {
      case 'ping': return {};
      case 'replSetInitiate':
        if (this.replicaSet) throw codeError('AlreadyInitialized');
        this.replicaSet = { version: 1, ...(value as { _id: string; members: { _id: number; host: string }[] }) };
        return {};
      case 'replSetGetConfig': return { config: structuredClone(this.replicaSet) };
      case 'replSetReconfig': {
        const next = value as NonNullable<FakeServer['replicaSet']>;
        if (next.version <= (this.replicaSet?.version ?? 0)) throw codeError('NewReplicaSetConfigurationIncompatible');
        this.replicaSet = next;
        return {};
      }
      case 'rotateCertificates':
        this.certificate = new X509Certificate(String(this.configured['certificate'])).toString();
        return {};
      case 'usersInfo':
        if (value === 1) return { users: [...this.users].map(([user, { roles }]) => ({ user, roles })) };
        return { users: this.users.has(String(value)) ? [{ user: value }] : [] };
      case 'rolesInfo': return { roles: this.roles.has(String(value)) ? [{ role: value }] : [] };
      case 'createRole': case 'updateRole':
        if ((name === 'createRole') === this.roles.has(String(value))) throw codeError('Location51002');
        this.roles.set(String(value), command);
        return {};
      case 'dropRole': this.roles.delete(String(value)); return {};
      case 'createUser': case 'updateUser':
        if ((name === 'createUser') === this.users.has(String(value))) throw codeError('Location51003');
        this.users.set(String(value), { password: String(command['pwd']), roles: command['roles'] as Doc[] });
        return {};
      case 'dropUser': this.users.delete(String(value)); return {};
      case 'listDatabases': return { databases: [...new Set([...this.databases.keys()].map((k) => k.split('.')[0]))].map((n) => ({ name: n })) };
      case 'listCollections': return cursor(this.databases.get(database) ?? []);
      case 'listIndexes': return cursor([{ name: '_id_' }]);
      case 'count': return { n: this.databases.get(`${database}.${String(value)}`)?.length ?? 1 };
      case 'drop':
        this.databases.set(database, (this.databases.get(database) ?? []).filter((c) => c['name'] !== value));
        return {};
      case 'dropDatabase': this.databases.delete(database); return {};
      case 'update': {
        const [first] = command['updates'] as { q: Doc; u: { $set?: Doc; $currentDate?: Doc } }[];
        const dates = Object.keys(first?.u.$currentDate ?? {}).map((key) => [key, new Date(this.now())]);
        this.databases.set(`${database}.${String(value)}`, [{ ...first?.q, ...first?.u.$set, ...Object.fromEntries(dates) }]);
        return {};
      }
      case 'find':
        if (value === 'oplog.rs') {
          const newest = (command['sort'] as { $natural: number }).$natural === -1;
          return cursor([{ wall: new Date(newest ? 7_200_000 : 0) }]);
        }
        return cursor((this.databases.get(`${database}.${String(value)}`) ?? [])
          .filter((d) => d['_id'] === (command['filter'] as Doc)['_id']));
      case 'serverStatus':
        return {
          uptime: 90_000, connections: { current: 20, available: 980 },
          opcounters: { insert: 1, query: 1, update: 1, delete: 1, getmore: 1, command: 95 },
          wiredTiger: { cache: { 'bytes currently in the cache': 50, 'maximum bytes configured': 200 } },
        };
    }
    throw new Error(`The fake MongoDB does not know: ${name}`);
  }
}

export const HOST_SAMPLE = `cpu  100 0 100 700 100 0 0 0 0 0
cpu0 100 0 100 700 100 0 0 0 0 0
MemTotal:        4000000 kB
MemAvailable:    3000000 kB
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:  999999    10    0    0    0     0          0         0   999999    10    0    0    0     0       0          0
  ens5: 1000 10 0 0 0 0 0 0 2000 10 0 0 0 0 0 0
 259       0 nvme0n1 10 0 100 5 20 0 200 5 0 5 10 0 0 0 0 0 0
 259       1 nvme0n1p1 10 0 50 5 20 0 100 5 0 5 10 0 0 0 0 0 0
Filesystem     1-blocks       Used   Available Capacity Mounted on
/dev/nvme0n1p1 1000000 250000 750000 25% /
`;

async function readAll(stdin: string | Uint8Array | Readable | undefined): Promise<Buffer> {
  if (stdin === undefined) return Buffer.alloc(0);
  if (typeof stdin === 'string' || stdin instanceof Uint8Array) return Buffer.from(stdin as Uint8Array);
  const parts: Buffer[] = [];
  for await (const part of stdin) parts.push(Buffer.from(part as Buffer));
  return Buffer.concat(parts);
}
