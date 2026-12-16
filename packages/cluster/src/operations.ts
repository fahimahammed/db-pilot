import { randomBytes, X509Certificate } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectFacts, ConnectionLostError, evaluatePreflight, type Step } from '@dbpilot/core';
import { type ClusterRecord, ClusterStore, type Database, type KeyRing, type NodeRecord } from '@dbpilot/store';
import { issueMemberCertificate } from './certificates.ts';
import { Cloudflare, namesOf, recordsFor } from './dns.ts';
import { isMongoError, LoginRefusedError, type Mongo, type MongoLogin } from './mongo.ts';
import { argsHash, type DatabaseNode } from './node.ts';

export const MONGODB_VERSIONS = ['8.0.40-17'] as const;
const MINUTE = 60_000;
/** Longer than the 14 minutes that the helper gives each apt command. */
const INSTALL_MS = 45 * MINUTE;
const PRIMARY_WAIT_MS = 60_000;
const ROLLBACK_MS = 75_000;
const ADMIN = 'dbpilot-admin';
const MONITOR = 'dbpilot-monitor';
const IMPORTER = 'dbpilot-import';
/** Names that people cannot use for their own users. */
export const isReservedUser = (name: string): boolean => name.startsWith('dbpilot-') || name === '__system';

export interface Accounts {
  admin: string;
  monitor: string;
}
export const secretContext = {
  accounts: (clusterId: string) => `cluster:${clusterId}:accounts`,
  caKey: (clusterId: string) => `cluster:${clusterId}:ca`,
  nodeKey: (nodeId: string) => `node:${nodeId}:tls`,
  operation: (id: string) => `operation:${id}`,
  dns: 'dns:token',
};

export interface StepContext {
  db: Database;
  keys: KeyRing;
  now: () => number;
  fetch: typeof fetch;
  importsDir: string;
  wait?: (ms: number) => Promise<unknown>;
  operationId: string;
  cluster: ClusterRecord;
  node: DatabaseNode;
  params: Record<string, unknown>;
  secret: string | null;
  /** Everything here is hidden in errors. Steps can add to it. */
  secrets: string[];
}

type Plan = (c: Tools) => Step[];
type Answer = 'done' | 'not_done' | 'unsure';

/** What the steps share. Desired state is read again for each step, never remembered. */
class Tools {
  readonly c: StepContext;
  readonly clusters: ClusterStore;
  readonly wait: (ms: number) => Promise<unknown>;

  constructor(c: StepContext) {
    this.c = c;
    this.clusters = new ClusterStore(c.db);
    this.wait = c.wait ?? ((ms) => sleep(ms));
    if (c.secret) c.secrets.push(c.secret);
    const { admin, monitor } = this.accounts();
    c.secrets.push(admin, monitor);
  }

  get cluster(): ClusterRecord {
    return this.clusters.get(this.c.cluster.id);
  }
  get member(): NodeRecord {
    return this.clusters.node(this.c.cluster.id);
  }
  text(name: string): string {
    const value = this.c.params[name];
    if (typeof value !== 'string') throw new Error(`The operation has no ${name}`);
    return value;
  }
  accounts(): Accounts {
    const { id, accountsSealed } = this.c.cluster;
    return JSON.parse(this.c.keys.unseal(accountsSealed, secretContext.accounts(id))) as Accounts;
  }
  as<T>(login: MongoLogin | null, work: (m: Mongo) => Promise<T>): Promise<T> {
    return this.c.node.mongo(this.cluster.caCertificate, login, work);
  }
  asAdmin<T>(work: (m: Mongo) => Promise<T>): Promise<T> {
    return this.as({ username: ADMIN, password: this.accounts().admin }, work);
  }
  canLogIn(username: string, password: string): Promise<boolean> {
    return this.as({ username, password }, async (m) => {
      await m.command('admin', { ping: 1 });
      return true;
    }).catch((error: unknown) => {
      if (error instanceof LoginRefusedError) return false;
      throw error;
    });
  }
  async helper(op: string, args: object = {}, timeoutMs?: number): Promise<void> {
    await this.c.node.installHelper();
    await this.c.node.helper(this.c.operationId, op, args, timeoutMs === undefined ? {} : { timeoutMs });
  }
  cloudflare(): { api: Cloudflare; zone: string; zoneId: string } {
    const settings = this.clusters.dns();
    if (!settings) throw new Error('Cloudflare is not set up any more');
    const token = this.c.keys.unseal(settings.tokenSealed, secretContext.dns);
    this.c.secrets.push(token);
    return { api: new Cloudflare(token, this.c.fetch), zone: settings.zone, zoneId: settings.zoneId };
  }
  get mark(): string {
    return `dbpilot:${this.c.cluster.id}`;
  }
}

/** Work that only this program has to remember. It is done as soon as `run` returns. */
function local(key: string, run: () => void | Promise<void>): Step {
  let finished = false;
  return {
    key,
    run: async () => {
      await run();
      finished = true;
    },
    check: async () => (finished ? 'done' : 'not_done'),
  };
}

const preflight = ({ c }: Tools): Step =>
  local('check-server', async () => {
    const problems = evaluatePreflight(await collectFacts(await c.node.session())).filter((f) => f.level === 'block');
    if (problems.length > 0) throw new Error(problems.map((p) => p.message).join(' '));
  });

const installHelper = ({ c }: Tools): Step => ({
  key: 'install-helper',
  run: () => c.node.installHelper(),
  check: async () => ((await c.node.helperIsCurrent()) ? 'done' : 'not_done'),
});

/** For operations of the helper whose receipt is the whole answer. */
const helperStep = (t: Tools, key: string, op: string, args: object, timeoutMs: number): Step => ({
  key,
  run: () => t.helper(op, args, timeoutMs),
  check: async () => ((await t.c.node.status()).receipts[op]?.argsSha256 === argsHash(args) ? 'done' : 'not_done'),
});

const installMongo = (t: Tools): Step => {
  const step = helperStep(t, 'install-mongodb', 'mongodb.install', { version: t.cluster.version }, INSTALL_MS);
  return {
    ...step,
    check: async () => {
      const installed = (await t.c.node.status()).packages['percona-server-mongodb-server'] ?? '';
      return installed.startsWith(t.cluster.version) ? step.check() : 'not_done';
    },
  };
};

async function firewallArgs(t: Tools, closed: boolean) {
  const { controller, port } = await t.c.node.whoConnects();
  const rules = t.clusters.rules(t.c.cluster.id).filter((r) => r.state !== 'deleting');
  const networks = (purpose: 'database' | 'ssh') =>
    rules.filter((r) => r.purpose === purpose).flatMap((r) => r.resolved);
  const unique = (list: string[]) => [...new Set(list)].sort();
  return {
    ssh: { port, from: unique([controller, ...networks('ssh')]) },
    clients: closed ? [] : unique(networks('database')),
  };
}

/** New rules stay only when a new connection can confirm them. The helper undoes them after 60 seconds. */
const firewall = (t: Tools, key = 'set-firewall', closed = false): Step => ({
  key,
  run: async () => {
    const { node } = t.c;
    await node.installHelper();
    const args = await firewallArgs(t, closed);
    // The helper refuses other content under a known id, but the addresses can change before a retry.
    const id = `${t.c.operationId}-${argsHash(args).slice(0, 8)}`;
    await node.helper(id, 'firewall.apply', args);
    // The old connection would work even under rules that lock dbpilot out.
    node.disconnect();
    try {
      await node.session();
    } catch (cause) {
      node.disconnect();
      throw new Error('The server cannot be reached with the new firewall rules. They undo themselves after 60 seconds.', { cause });
    }
    await node.helper(id, 'firewall.confirm');
  },
  check: async () => {
    const { receipts, firewall: state } = await t.c.node.status();
    if (state.rollbackPending) throw new ConnectionLostError('New firewall rules wait to be confirmed or undone');
    const wanted = argsHash(await firewallArgs(t, closed));
    return state.loaded && receipts['firewall.apply']?.argsSha256 === wanted ? 'done' : 'not_done';
  },
});

function configureArgs(t: Tools) {
  const { id, name, caCertificate, maxConnections } = t.cluster;
  const { address, hostname, certificate, keySealed, id: nodeId } = t.member;
  const key = t.c.keys.unseal(keySealed, secretContext.nodeKey(nodeId));
  return {
    clusterId: id, replicaSet: name, address, hostname: hostname ?? '',
    ca: caCertificate, certificate: certificate + key, maxConnections,
  };
}

const configure = (t: Tools, key = 'configure-mongodb'): Step => ({
  key,
  run: () => t.helper('mongodb.configure', configureArgs(t), 10 * MINUTE),
  check: async () => {
    const { receipts, mongod } = await t.c.node.status();
    if (receipts['mongodb.configure']?.argsSha256 !== argsHash(configureArgs(t))) return 'not_done';
    return mongod.active === 'active' && mongod.enabled === 'enabled' ? 'done' : 'not_done';
  },
});

async function isPrimary(m: Mongo, name: string): Promise<boolean> {
  const hello = await m.command('admin', { hello: 1 });
  if (hello['setName'] !== undefined && hello['setName'] !== name) {
    throw new Error('This MongoDB belongs to another replica set');
  }
  return hello['setName'] === name && hello['isWritablePrimary'] === true;
}

async function waitForPrimary(t: Tools, m: Mongo): Promise<void> {
  for (let waited = 0; !(await isPrimary(m, t.cluster.name)); waited += 1000) {
    if (waited >= PRIMARY_WAIT_MS) throw new Error('The replica set has no primary after 60 seconds');
    await t.wait(1000);
  }
}

/** With localhost access before the first user exists, MongoDB allows exactly this and the first user. */
const startReplicaSet = (t: Tools): Step => ({
  key: 'start-replica-set',
  run: () =>
    t.as(null, async (m) => {
      const { hostname, address } = t.member;
      const config = { _id: t.cluster.name, members: [{ _id: 0, host: `${hostname ?? address}:27017` }] };
      await m.command('admin', { replSetInitiate: config }).catch((error: unknown) => {
        if (!isMongoError(error, 'AlreadyInitialized')) throw error;
      });
      await waitForPrimary(t, m);
    }),
  check: () => t.as(null, async (m): Promise<Answer> => ((await isPrimary(m, t.cluster.name)) ? 'done' : 'not_done')),
});

async function saveUser(m: Mongo, username: string, password: string, roles: { role: string; db: string }[]) {
  const { users } = (await m.command('admin', { usersInfo: username })) as unknown as { users: unknown[] };
  const command = users.length > 0 ? { updateUser: username } : { createUser: username };
  await m.command('admin', { ...command, pwd: password, roles, writeConcern: { w: 'majority' } });
}

const accounts = (t: Tools): Step => {
  const { admin, monitor } = t.accounts();
  return {
    key: 'create-accounts',
    run: async () => {
      if (!(await t.canLogIn(ADMIN, admin))) {
        await t.as(null, (m) =>
          m.command('admin', {
            createUser: ADMIN, pwd: admin, roles: [{ role: 'root', db: 'admin' }], writeConcern: { w: 'majority' },
          }));
      }
      await t.asAdmin((m) =>
        saveUser(m, MONITOR, monitor, [{ role: 'clusterMonitor', db: 'admin' }, { role: 'read', db: 'local' }]));
    },
    check: async () =>
      ((await t.canLogIn(ADMIN, admin)) && (await t.canLogIn(MONITOR, monitor)) ? 'done' : 'not_done'),
  };
};

const verify = (t: Tools): Step =>
  local('verify', async () => {
    const { firewall: rules } = await t.c.node.status();
    if (!rules.loaded) throw new Error('The firewall is not active');
    await t.asAdmin(async (m) => {
      if (!(await isPrimary(m, t.cluster.name))) throw new Error('The database has no primary');
      if (!sameCertificate(await m.shownCertificate(), t.member.certificate)) {
        throw new Error('MongoDB shows another certificate than the one that dbpilot made');
      }
    });
    const open = await t.as(null, (m) => m.command('admin', { listDatabases: 1 })).then(() => true, (error: unknown) => {
      if (error instanceof ConnectionLostError) throw error;
      return false;
    });
    if (open) throw new Error('MongoDB answers without a login');
  });

const limitRoot = ({ c }: Tools): Step => ({
  key: 'limit-root-access',
  run: () => c.node.removeFullRoot(),
  check: async () => ((await c.node.hasFullRoot()) ? 'not_done' : 'done'),
});

const sameCertificate = (a: string, b: string): boolean => a.replace(/\s/g, '') === b.replace(/\s/g, '');

/** A new certificate for the node, unless an earlier attempt of this operation already made one. */
const issue = (t: Tools, hostname: () => string | null): Step => {
  const isNew = () => t.member.certificate !== t.text('previousCertificate') && t.member.hostname === hostname();
  return {
    key: 'issue-certificate',
    run: async () => {
      if (isNew()) return;
      const { cluster, member, c } = t;
      const ca = {
        clusterId: cluster.id, certificate: cluster.caCertificate,
        privateKey: c.keys.unseal(cluster.caKeySealed, secretContext.caKey(cluster.id)),
      };
      const names = { clusterId: cluster.id, ips: ['127.0.0.1', ...new Set([member.address, member.publicAddress])], hostname: hostname() };
      const { certificate, privateKey } = issueMemberCertificate(ca, names, c.now());
      t.clusters.setCertificate(member.id, {
        hostname: names.hostname, certificate,
        keySealed: c.keys.seal(privateKey, secretContext.nodeKey(member.id)),
      });
    },
    check: async () => (isNew() ? 'done' : 'not_done'),
  };
};

/** MongoDB changes to the new certificate without closing connections. */
const loadCertificate = (t: Tools): Step => ({
  key: 'use-certificate',
  run: () => t.asAdmin(async (m) => void (await m.command('admin', { rotateCertificates: 1 }))),
  check: () =>
    t.asAdmin(async (m): Promise<Answer> =>
      (sameCertificate(await m.shownCertificate(), t.member.certificate) ? 'done' : 'not_done')),
});

/** Only now does the new end date count. Until then, the old certificate still has to be renewed. */
const certificateInUse = (t: Tools): void =>
  t.clusters.setCertificateExpiry(t.member.id, Date.parse(new X509Certificate(t.member.certificate).validTo));

const renameMember = (t: Tools): Step => {
  const wanted = () => `${t.member.hostname}:27017`;
  const read = async (m: Mongo) =>
    (await m.command('admin', { replSetGetConfig: 1 }))['config'] as { version: number; members: { host: string }[] };
  return {
    key: 'rename-member',
    run: () =>
      t.asAdmin(async (m) => {
        const config = await read(m);
        const [member] = config.members;
        if (!member || config.members.length !== 1) throw new Error('The replica set does not have exactly one member');
        member.host = wanted();
        await m.command('admin', { replSetReconfig: { ...config, version: config.version + 1 } });
        await waitForPrimary(t, m);
      }),
    check: () =>
      t.asAdmin(async (m): Promise<Answer> => {
        if ((await read(m)).members[0]?.host !== wanted()) return 'not_done';
        if (await isPrimary(m, t.cluster.name)) return 'done';
        throw new ConnectionLostError('The database has no primary at this moment');
      }),
  };
};

const publishRecords = (t: Tools): Step => {
  const wanted = (zone: string) => recordsFor(t.cluster.name, zone, t.member.publicAddress);
  return {
    key: 'publish-dns',
    run: async () => {
      const { api, zone, zoneId } = t.cloudflare();
      if (zone !== t.text('zone')) throw new Error('The DNS zone was changed in the meantime. Start again');
      await api.publish(zoneId, wanted(zone), t.mark);
    },
    check: async () => {
      const { api, zone, zoneId } = t.cloudflare();
      return (await api.isPublished(zoneId, wanted(zone), t.mark)) ? 'done' : 'not_done';
    },
  };
};

const removeRecords = (t: Tools): Step => {
  const connect = () => {
    const { api, zone, zoneId } = t.cloudflare();
    // Looking in another zone would find nothing and leave the real records behind.
    if (t.member.hostname !== namesOf(t.cluster.name, zone).member) {
      throw new Error(`${t.member.hostname} is in another zone than ${zone}. Save the Cloudflare settings of that zone first`);
    }
    return { api, zoneId };
  };
  return {
    key: 'remove-dns',
    run: async () => {
      if (t.member.hostname === null) return;
      const { api, zoneId } = connect();
      await api.removeOwn(zoneId, t.mark);
    },
    check: async () => {
      if (t.member.hostname === null) return 'done';
      const { api, zoneId } = connect();
      return (await api.ownRecords(zoneId, t.mark)).length === 0 ? 'done' : 'not_done';
    },
  };
};

/** A server where the creation stopped early has nothing to stop. */
const onlyWithHelper = (t: Tools, step: Step): Step => ({
  key: step.key,
  run: async () => {
    if (await t.c.node.hasHelper()) await step.run();
  },
  check: async () => ((await t.c.node.hasHelper()) ? step.check() : 'done'),
});

const closeFirewall = (t: Tools): Step => {
  const step = firewall(t, 'close-firewall', true);
  const neverOpened = async () => (await t.c.node.status()).receipts['firewall.apply'] === undefined;
  return onlyWithHelper(t, {
    key: step.key,
    run: async () => {
      if (!(await neverOpened())) await step.run();
    },
    check: async () => ((await neverOpened()) ? 'done' : step.check()),
  });
};

/** Uses rules that lock dbpilot out, and proves that the server undoes them without help. */
const lockOut = (t: Tools): Step =>
  local('lock-out-and-return', async () => {
    const { node, operationId } = t.c;
    const { port } = await node.whoConnects();
    await node.installHelper();
    // An address for documentation. Nobody has it.
    await node.helper(operationId, 'firewall.apply', { ssh: { port, from: ['192.0.2.1/32'] }, clients: [] });
    node.disconnect();
    const reachable = () => node.session().then(() => true, (error: unknown) => {
      node.disconnect();
      if (error instanceof ConnectionLostError) return false;
      throw error;
    });
    const wasReachable = await reachable();
    node.disconnect();
    await t.wait(ROLLBACK_MS);
    if (!(await reachable())) throw new ConnectionLostError('The server cannot be reached again yet');
    const { firewall: state } = await node.status();
    if (state.rollbackPending || !state.loaded) throw new Error('The firewall did not return to its saved rules');
    if (wasReachable) throw new Error('The firewall did not block this controller, so something else accepts connections');
  });

interface ImportMark { state?: string; to?: string }
const readMark = async (t: Tools, m: Mongo): Promise<ImportMark | undefined> => {
  const answer = await m.command('dbpilot', { find: 'imports', filter: { _id: t.c.operationId }, limit: 1 });
  return (answer['cursor'] as { firstBatch: ImportMark[] }).firstBatch[0];
};

const hasCollections = async (m: Mongo, database: string): Promise<boolean> => {
  const found = await m.command(database, { listCollections: 1, nameOnly: true });
  return (found['cursor'] as { firstBatch: unknown[] }).firstBatch.length > 0;
};

/** The mark says that this operation may empty the database again, because it was empty before. */
const reserveDatabase = (t: Tools): Step => ({
  key: 'check-target',
  run: () =>
    t.asAdmin(async (m) => {
      const to = t.text('to');
      if (await hasCollections(m, to)) {
        throw new Error(`The database ${to} already has data. Import into a new one`);
      }
      await m.command('dbpilot', {
        update: 'imports', writeConcern: { w: 'majority' },
        updates: [{ q: { _id: t.c.operationId }, u: { $set: { to, state: 'started' } }, upsert: true }],
      });
    }),
  check: () => t.asAdmin(async (m): Promise<Answer> => ((await readMark(t, m)) ? 'done' : 'not_done')),
});

const restoreArchive = (t: Tools): Step => ({
  key: 'restore-archive',
  run: async () => {
    const { c } = t;
    const [to, from, file] = [t.text('to'), t.text('from'), join(c.importsDir, t.text('file'))];
    const { size } = await stat(file);
    if (size !== c.params['bytes']) throw new Error('The file changed after the import was started');
    const password = randomBytes(24).toString('hex');
    c.secrets.push(password);
    await t.asAdmin(async (m) => {
      if ((await readMark(t, m))?.to !== to) throw new Error('This database is not reserved for the import');
      await m.command(to, { dropDatabase: 1, writeConcern: { w: 'majority' } });
      // It can change only the new database, whatever the archive contains.
      await saveUser(m, IMPORTER, password, [{ role: 'readWrite', db: to }, { role: 'dbAdmin', db: to }]);
    });
    const uri = `mongodb://${IMPORTER}:${password}@127.0.0.1:27017/?tls=true&tlsCAFile=/etc/dbpilot/tls/ca.pem&authSource=admin&directConnection=true`;
    await c.node.installHelper();
    await c.node.helper(
      c.operationId, 'mongodb.import', { uri, from, to, bytes: size, gzip: c.params['gzip'] === true },
      {
        timeoutMs: 24 * 60 * MINUTE,
        body: (line) => Readable.from((async function* () {
          yield Buffer.from(line);
          yield* createReadStream(file) as AsyncIterable<Buffer>;
        })()),
      },
    );
  },
  check: async () =>
    ((await t.c.node.status()).receipts['mongodb.import']?.operationId === t.c.operationId ? 'done' : 'not_done'),
});

/** mongorestore calls it a success when the archive has no database with this name. */
const checkImported = (t: Tools): Step => ({
  key: 'check-data',
  run: async () => {
    if (!(await t.asAdmin((m) => hasCollections(m, t.text('to'))))) {
      throw new Error(`The file has no data of a database named ${t.text('from')}. Nothing was imported`);
    }
  },
  check: async () => ((await t.asAdmin((m) => hasCollections(m, t.text('to')))) ? 'done' : 'not_done'),
});

const userExists = async (m: Mongo, username: string): Promise<boolean> =>
  ((await m.command('admin', { usersInfo: username }))['users'] as unknown[]).length > 0;

const dropUser = (t: Tools, key: string, username: string): Step => ({
  key,
  run: () =>
    t.asAdmin(async (m) => {
      if (await userExists(m, username)) await m.command('admin', { dropUser: username, writeConcern: { w: 'majority' } });
    }),
  check: () => t.asAdmin(async (m): Promise<Answer> => ((await userExists(m, username)) ? 'not_done' : 'done')),
});

/** Every operation that changes a cluster, with its steps in order. */
export const PLANS = {
  create: (t) => [
    preflight(t),
    installHelper(t),
    helperStep(t, 'prepare-system', 'system.prepare', {}, INSTALL_MS),
    installMongo(t),
    firewall(t),
    configure(t),
    startReplicaSet(t),
    accounts(t),
    verify(t),
    limitRoot(t),
    local('finish', () => {
      t.clusters.rulesApplied(t.cluster.id);
      t.clusters.setStatus(t.cluster.id, 'ready');
    }),
  ],
  access: (t) => [firewall(t), local('finish', () => t.clusters.rulesApplied(t.cluster.id))],
  'firewall-test': (t) => [lockOut(t)],
  connections: (t) => [configure(t)],
  certificate: (t) => [
    issue(t, () => t.member.hostname),
    configure(t, 'install-certificate'),
    loadCertificate(t),
    local('finish', () => certificateInUse(t)),
  ],
  dns: (t) => [
    issue(t, () => namesOf(t.cluster.name, t.text('zone')).member),
    configure(t, 'install-certificate'),
    loadCertificate(t),
    publishRecords(t),
    renameMember(t),
    local('finish', () => {
      certificateInUse(t);
      t.clusters.setZone(t.cluster.id, t.text('zone'));
    }),
  ],
  'save-user': (t) => {
    const username = t.text('username');
    const password = t.c.secret ?? '';
    const { database, role } = t.clusters.user(t.cluster.id, username);
    return [
      {
        key: 'save-user',
        run: () => t.asAdmin((m) => saveUser(m, username, password, [{ role, db: database }])),
        check: async () => ((await t.canLogIn(username, password)) ? 'done' : 'not_done'),
      },
      local('finish', () => t.clusters.setUserState(t.cluster.id, username, 'ready')),
    ];
  },
  'delete-user': (t) => [
    dropUser(t, 'delete-user', t.text('username')),
    local('finish', () => t.clusters.removeUser(t.cluster.id, t.text('username'))),
  ],
  import: (t) => [reserveDatabase(t), restoreArchive(t), dropUser(t, 'remove-import-user', IMPORTER), checkImported(t)],
  delete: (t) => [
    removeRecords(t),
    onlyWithHelper(t, helperStep(t, 'stop-mongodb', 'mongodb.retire', {}, 5 * MINUTE)),
    closeFirewall(t),
    local('finish', () => t.clusters.setStatus(t.cluster.id, 'deleted')),
  ],
  /** For a server that is gone. Nothing is changed on it. */
  forget: (t) => [removeRecords(t), local('finish', () => t.clusters.setStatus(t.cluster.id, 'deleted'))],
} satisfies Record<string, Plan>;
export type OperationType = keyof typeof PLANS;

export function buildSteps(type: string, context: StepContext): Step[] {
  const plan = (PLANS as Record<string, Plan | undefined>)[type];
  if (!plan) throw new Error(`This version of dbpilot does not know the operation "${type}"`);
  return plan(new Tools(context));
}
