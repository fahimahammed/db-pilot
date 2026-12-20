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

interface FakeConfig {
  _id: string;
  version: number;
  members: { _id: number; host: string; votes?: number; priority?: number }[];
}
const votes = (m: FakeConfig['members'][number]): boolean => m.votes !== 0;

/** What the members of one replica set share. A fake copy is complete as soon as `copying` ends. */
class FakeSet {
  config: FakeConfig | null = null;
  users = new Map<string, { password: string; roles: Doc[] }>();
  databases = new Map<string, Doc[]>();
  roles = new Map<string, Doc>();
  servers = new Map<number, FakeServer>();
  term = 0;
  electedAt = 0;
  lastPrimary: FakeServer | undefined;

  copy(): FakeSet {
    const set = new FakeSet();
    Object.assign(set, structuredClone({ users: this.users, databases: this.databases, roles: this.roles, term: this.term }));
    return set;
  }
  /** Elects as MongoDB does: only with a majority, and only a member that votes and has the data. */
  primary(except?: FakeServer): FakeServer | undefined {
    const voters = (this.config?.members ?? []).filter(votes).map((m) => this.servers.get(m._id));
    const up = voters.filter((v) => v?.works);
    if (up.length * 2 <= voters.length) return undefined;
    if (this.lastPrimary !== except && this.lastPrimary && up.includes(this.lastPrimary)) return this.lastPrimary;
    const next = up.find((v) => v !== except && v?.copying === 0);
    if (!next) return undefined;
    this.term++;
    this.electedAt = next.now();
    return (this.lastPrimary = next);
  }
}

/** Several fake servers that can reach each other, if their firewalls allow it. */
export class FakeNetwork {
  readonly servers: FakeServer[];
  constructor(...servers: FakeServer[]) {
    this.servers = servers;
    for (const [i, server] of servers.entries()) {
      server.network = this;
      server.port = i + 1;
    }
  }
  at = (address: string): FakeServer => {
    const found = this.servers.find((s) => s.address === address);
    if (!found) throw new Error(`Cannot connect: nothing at ${address}`);
    return found;
  };
  openSsh: OpenSsh = async (target, key) => this.at(target.host).openSsh(target, key);
  connectMongo: ConnectMongo = async (target) => {
    const server = this.servers.find((s) => s.port === target.port);
    if (!server) throw new ConnectionLostError('nothing listens');
    return server.connectMongo(target);
  };
  wait = async (ms: number): Promise<void> => {
    for (const server of this.servers) await server.wait(ms);
    // Work that waits for long lets others go on.
    await new Promise((resolve) => setImmediate(resolve));
  };
  get primary(): FakeServer | undefined {
    return this.servers.map((s) => s.set.primary()).find((p) => p !== undefined);
  }
}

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
  /** The MongoDB program that runs. It changes only with a restart. */
  running: string | undefined;
  /** What `logs.read` finds, newest last. */
  logLines: string[] = [];
  #restartNeeded = false;
  mongod = { active: 'inactive', enabled: 'disabled' };
  rules: Rules | null = null;
  saved: Rules | null = null;
  pending: { id: string; sha: string; rules: Rules } | null = null;
  configured: Doc = {};
  certificate = '';
  set = new FakeSet();
  address: string;
  port = 1;
  network: FakeNetwork | undefined;
  /** How often somebody must look before the copy of the data is done. */
  copying = 0;
  copyRounds = 2;
  lag = 0;
  imported = '';
  busy = false;
  down = false;
  /** The storage that PBM on this server can reach. */
  storage: FakeBucket | undefined;
  backupArgs: { password: string; archive: boolean; storage: Doc } | null = null;
  agent = { active: 'inactive', enabled: 'disabled' };
  now: () => number = Date.now;
  /** What PBM says in place of doing its work. */
  pbmError = '';
  /** Called before each command. Throw to lose the connection before it, or return a function to lose it after. */
  trouble: ((command: string, index: number) => (() => void) | undefined) | undefined;
  #count = 0;

  constructor(address = '10.0.0.5') {
    this.address = address;
    this.facts['printenv SSH_CONNECTION'] = `10.0.0.1 50000 ${address} 22\n`;
  }

  get replicaSet() { return this.set.config; }
  get users() { return this.set.users; }
  set users(users) { this.set.users = users; }
  get databases() { return this.set.databases; }
  set databases(databases) { this.set.databases = databases; }
  get roles() { return this.set.roles; }

  get works(): boolean {
    return !this.down && this.mongod.active === 'active';
  }
  get isPrimary(): boolean {
    return this.works && this.set.primary() === this;
  }
  /** The server behind a name in the replica set, as this server finds it. */
  #peer(host: string): FakeServer | undefined {
    const name = host.replace(/:27017$/, '');
    const { address, hostname, hosts = [] } = this.configured as { address?: string; hostname?: string; hosts?: { address: string; hostname: string }[] };
    if (name === address || name === hostname) return this;
    const ip = hosts.find((h) => h.hostname === name)?.address ?? name;
    return this.network?.servers.find((s) => s.address === ip);
  }
  #reaches(other: FakeServer): boolean {
    return other === this || (other.works && (other.rules?.clients ?? []).some((c) => c === `${this.address}/32` || c === '0.0.0.0/0'));
  }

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
      forward: async () => ({ port: this.port, close() {} }),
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
    const reach = /^timeout 5 bash -c '<\/dev\/tcp\/([\d.]+)\/27017'$/.exec(command);
    if (reach) {
      const other = this.#peer(reach[1] ?? '');
      return other && this.#reaches(other) ? ok() : no(124);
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
    if (op === 'logs.read') {
      const wanted = String(args['contains']).toLowerCase();
      const found = this.logLines.filter((l) => l.toLowerCase().includes(wanted));
      return { protocol: 1, ok: true, result: { lines: found.slice(-Number(args['lines'])), truncated: found.length > Number(args['lines']) } };
    }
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
      case 'mongodb.install': {
        const before = this.packages['percona-server-mongodb-server'];
        const wanted = `${String(args['version'])}.noble`;
        if (before !== undefined && before !== wanted) this.#restartNeeded = true;
        this.packages['percona-server-mongodb-server'] = wanted;
        return done();
      }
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
        const restarts = this.configured['maxConnections'] !== args['maxConnections'] || this.mongod.active !== 'active' ||
          this.#restartNeeded;
        if (restarts) {
          this.running = this.packages['percona-server-mongodb-server']?.replace('.noble', '');
          this.#restartNeeded = false;
        }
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
      case 'server.reset': {
        if (old?.['operationId'] !== id && this.receipts['mongodb.retire'] === undefined) return fail('dbpilot did not stop MongoDB on this server');
        if (this.mongod.active === 'active' || this.agent.active === 'active') return fail('MongoDB is running, so nothing is removed');
        this.set = new FakeSet();
        this.configured = {};
        this.certificate = '';
        this.packages = {};
        this.running = undefined;
        this.receipts = {};
        return done();
      }
      case 'backup.install':
        this.packages['percona-backup-mongodb'] = `${String(args['version'])}-1.noble`;
        return done();
      case 'backup.connect': {
        const wanted = args as unknown as NonNullable<FakeServer['backupArgs']>;
        if (this.users.get('dbpilot-backup')?.password !== wanted.password) return fail('PBM cannot log in');
        if (!this.packages['percona-backup-mongodb']) return fail('PBM is not installed');
        if (args['member'] && !this.replicaSet?.members.some((m) => m.host === args['member'])) return fail('PBM does not know the agent');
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
    if (!this.works) throw new ConnectionLostError('MongoDB does not answer');
    if (login && this.users.get(login.username)?.password !== login.password) throw new LoginRefusedError('refused');
    return {
      command: async (database, command) => {
        const after = this.trouble?.(`mongo ${Object.keys(command)[0]}`, this.#count++);
        const answer = this.#command(database, command, login !== null);
        after?.();
        return answer;
      },
      shownCertificate: async () => this.certificate,
      close: async () => {},
    };
  };

  #status(): Doc {
    const primary = this.set.primary();
    const members = (this.replicaSet?.members ?? []).map(({ _id }) => {
      const server = this.set.servers.get(_id);
      const healthy = server !== undefined && this.#reaches(server) && server.works;
      const state = !healthy ? 8 : server.copying > 0 ? 5 : server === primary ? 1 : 2;
      if (healthy && server.copying > 0) server.copying--;
      const optimeDate = new Date(state === 1 ? this.now() : state === 2 ? this.now() - server!.lag * 1000 : 0);
      return {
        _id, health: healthy ? 1 : 0, state, optimeDate, ...(server === this && { self: true }),
        ...(state === 1 && { electionDate: new Date(this.set.electedAt) }),
      };
    });
    return { set: this.replicaSet?._id, term: this.set.term, myState: members.find((m) => m.self)?.state, members };
  }

  /** Refuses what MongoDB refuses. A vote before the data is there is allowed by MongoDB, but never by dbpilot. */
  #reconfigure(next: FakeConfig, force: boolean): void {
    const old = this.replicaSet;
    if (!old) throw codeError('NotYetInitialized');
    if (next.version <= old.version) throw codeError('NewReplicaSetConfigurationIncompatible');
    const voters = (c: FakeConfig) => c.members.filter(votes).map((m) => m._id);
    const changed = [...voters(old).filter((id) => !voters(next).includes(id)), ...voters(next).filter((id) => !voters(old).includes(id))];
    if (!force && changed.length > 1) throw codeError('NewReplicaSetConfigurationIncompatible', 'at most one voting member');
    const servers = new Map(next.members.map((m) => [m._id, this.#peer(m.host) ?? this.set.servers.get(m._id)]));
    if (![...servers.values()].includes(this)) throw codeError('NewReplicaSetConfigurationIncompatible', 'this member is not in it');
    for (const [id, server] of servers) {
      const isNew = !old.members.some((m) => m._id === id);
      if (!server || (isNew && (!this.#reaches(server) || !server.#reaches(this)))) throw codeError('NodeNotFound', `cannot reach member ${id}`);
      if (changed.includes(id) && server.copying > 0) throw new Error(`BROKEN RULE: member ${id} got a vote before it had the data`);
      if (isNew && server.replicaSet) throw codeError('NewReplicaSetConfigurationIncompatible', 'it belongs to another set');
      if (isNew && voters(next).includes(id)) throw new Error(`BROKEN RULE: member ${id} joined with a vote`);
    }
    const up = next.members.filter((m) => votes(m) && servers.get(m._id)?.works);
    if (!force && up.length * 2 <= voters(next).length) throw codeError('CurrentConfigNotCommittedYet');
    const gone = old.members.flatMap((m) => (servers.has(m._id) ? [] : [this.set.servers.get(m._id)]));
    if (force) {
      // Members that are left out know nothing of this, and keep their own copy with the old configuration.
      const { servers: before, lastPrimary } = this.set;
      this.set = Object.assign(this.set.copy(), { servers: before, lastPrimary: lastPrimary === this ? this : undefined });
    } else {
      for (const server of gone) if (server) server.set = server.set.copy();
    }
    this.set.config = structuredClone(next);
    this.set.servers = servers as Map<number, FakeServer>;
    for (const server of servers.values()) {
      if (!server || server.set === this.set) continue;
      server.set = this.set;
      server.copying = server.copyRounds;
    }
  }

  #command(database: string, command: Doc, loggedIn: boolean): Doc {
    const name = Object.keys(command)[0] ?? '';
    const value = command[name];
    if (name === 'hello') {
      if (!this.replicaSet) return { isreplicaset: true };
      return { setName: this.replicaSet._id, isWritablePrimary: this.isPrimary, secondary: !this.isPrimary && this.copying === 0 };
    }
    const localhostException = this.users.size === 0 && ['replSetInitiate', 'createUser'].includes(name);
    if (!loggedIn && !localhostException) throw codeError('Unauthorized');
    const forced = name === 'replSetReconfig' && command['force'] === true;
    if (WRITES.has(name) && !forced && !this.isPrimary) throw codeError('NotWritablePrimary', 'not primary');
    const cursor = (firstBatch: unknown[]) => ({ cursor: { firstBatch } });
    switch (name) {
      case 'ping': return {};
      case 'replSetInitiate':
        if (this.replicaSet) throw codeError('AlreadyInitialized');
        this.set.config = { version: 1, ...(value as Omit<FakeConfig, 'version'>) };
        this.set.servers.set(0, this);
        return {};
      case 'replSetGetConfig': return { config: structuredClone(this.replicaSet) };
      case 'replSetGetStatus': return this.#status();
      case 'replSetReconfig': this.#reconfigure(value as FakeConfig, forced); return {};
      case 'replSetStepDown':
        if (!this.set.primary(this) || this.set.lastPrimary === this) throw codeError('ExceededTimeLimit', 'No electable secondaries caught up');
        return {};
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
      case 'buildInfo': return { version: this.running ?? 'unknown' };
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

const WRITES = new Set([
  'replSetReconfig', 'replSetStepDown', 'createRole', 'updateRole', 'dropRole', 'createUser', 'updateUser', 'dropUser', 'drop',
  'dropDatabase', 'update',
]);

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
