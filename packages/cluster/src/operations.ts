import { randomBytes, X509Certificate } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ConnectionLostError, type Step } from '@dbpilot/core';
import * as backup from './backup-steps.ts';
import { issueMemberCertificate } from './certificates.ts';
import { namesOf } from './dns.ts';
import * as members from './member-steps.ts';
import { isMongoError, type Mongo } from './mongo.ts';
import {
  checkServer, closeFirewall, configure, firewall, installHelper, installMongo, limitRoot, peers, prepareSystem, sameCertificate,
  stopMongo, verify,
} from './server-steps.ts';
import {
  ADMIN, type Answer, each, hasCollections, IMPORTER, isPrimary, local, MINUTE, MONITOR, MONITOR_ROLES, type Plan, readConfig,
  ROLLBACK_MS, saveUser, secretContext, type StepContext, type Target, Tools, userExists, waitForPrimary,
} from './tools.ts';

export { MONGODB_VERSIONS } from './versions.ts';

/** With one member. Others join later, also in a new database. With localhost access before the first user exists, MongoDB allows exactly this and the first user. */
const startReplicaSet = (t: Tools): Step => ({
  key: 'start-replica-set',
  run: () =>
    t.on(t.first, null, async (m) => {
      const config = { _id: t.cluster.name, members: [{ _id: t.first.setId, host: t.first.host }] };
      await m.command('admin', { replSetInitiate: config }).catch((error: unknown) => {
        if (!isMongoError(error, 'AlreadyInitialized')) throw error;
      });
      await waitForPrimary(t, m);
    }),
  check: () => t.on(t.first, null, async (m): Promise<Answer> => ((await isPrimary(m, t.cluster.name)) ? 'done' : 'not_done')),
});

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
        saveUser(m, MONITOR, monitor, MONITOR_ROLES));
    },
    check: async () =>
      ((await t.canLogIn(ADMIN, admin)) && (await t.canLogIn(MONITOR, monitor)) ? 'done' : 'not_done'),
  };
};

/** A new certificate for each server, unless an earlier attempt of this operation already made it. */
const issue = (t: Tools, hostnameOf: (number: number) => string | null): Step => {
  const before = t.c.params['previousCertificates'];
  const pending = (): Target[] => t.targets.filter(({ record: { certificate, hostname, number } }) =>
    (Array.isArray(before) && before.includes(certificate)) || hostname !== hostnameOf(number));
  return {
    key: 'issue-certificate',
    run: async () => {
      const { cluster, c } = t;
      const ca = {
        clusterId: cluster.id, certificate: cluster.caCertificate,
        privateKey: c.keys.unseal(cluster.caKeySealed, secretContext.caKey(cluster.id)),
      };
      for (const { record } of pending()) {
        const hostname = hostnameOf(record.number);
        const ips = ['127.0.0.1', ...new Set([record.address, record.publicAddress])];
        const { certificate, privateKey } = issueMemberCertificate(ca, { clusterId: cluster.id, ips, hostname }, c.now());
        t.clusters.setCertificate(record.id, {
          hostname, certificate, keySealed: c.keys.seal(privateKey, secretContext.nodeKey(record.id)),
        });
      }
    },
    check: async () => (pending().length === 0 ? 'done' : 'not_done'),
  };
};

/** MongoDB changes to the new certificate without closing connections. */
const loadCertificate = (t: Tools): Step =>
  each(t, 'use-certificate', () => t.targets, (n) => ({
    key: 'use-certificate',
    run: () => t.on(n, t.admin, async (m) => void (await m.command('admin', { rotateCertificates: 1 }))),
    check: () =>
      t.on(n, t.admin, async (m): Promise<Answer> =>
        (sameCertificate(await m.shownCertificate(), n.record.certificate) ? 'done' : 'not_done')),
  }));

/** Only now does the new end date count. Until then, the old certificate still has to be renewed. */
const certificateInUse = (t: Tools): void => {
  for (const { record } of t.targets) {
    t.clusters.setCertificateExpiry(record.id, Date.parse(new X509Certificate(record.certificate).validTo));
  }
};

/** One name in each reconfiguration, so there is never more than one member that the others look for again. */
const renameMembers = (t: Tools): Step => ({
  key: 'rename-member',
  run: async () => {
    for (const n of t.targets) {
      const config = await t.asAdmin(readConfig);
      const known = config.members.find((m) => m._id === n.setId);
      if (!known || known.host === n.host) continue;
      await members.reconfigure(t, (c) => {
        for (const m of c.members) if (m._id === n.setId) m.host = n.host;
      });
      await members.waitUntilHealthy(t);
    }
  },
  check: async () => {
    const config = await t.asAdmin(readConfig);
    return t.targets.every((n) => config.members.find((m) => m._id === n.setId)?.host === n.host) ? 'done' : 'not_done';
  },
});

/** Removes the old data from the server. The operation id is in the check, because the same receipt stays from older resets. */
const wipeServer = (t: Tools): Step => {
  const n = () => t.target(t.text('nodeId'));
  return {
    key: 'wipe-server',
    run: () => n().helper('server.reset', {}, 10 * MINUTE),
    check: async () => ((await n().node.status()).receipts['server.reset']?.operationId === t.c.operationId ? 'done' : 'not_done'),
  };
};

const removeRecords = (t: Tools): Step => {
  const named = () => t.clusters.members(t.cluster.id).find((n) => n.hostname !== null);
  const connect = ({ hostname, number }: { hostname: string | null; number: number }) => {
    const { api, zone, zoneId } = t.cloudflare();
    // Looking in another zone would find nothing and leave the real records behind.
    if (hostname !== namesOf(t.cluster.name, zone).member(number)) {
      throw new Error(`${hostname} is in another zone than ${zone}. Save the Cloudflare settings of that zone first`);
    }
    return { api, zoneId };
  };
  return {
    key: 'remove-dns',
    run: async () => {
      const n = named();
      if (!n) return;
      const { api, zoneId } = connect(n);
      await api.removeOwn(zoneId, t.mark);
    },
    check: async () => {
      const n = named();
      if (!n) return 'done';
      const { api, zoneId } = connect(n);
      return (await api.ownRecords(zoneId, t.mark)).length === 0 ? 'done' : 'not_done';
    },
  };
};

/** Uses rules that lock dbpilot out, and proves that the server undoes them without help. */
const lockOut = (t: Tools, n: Target): Step =>
  local('lock-out-and-return', async () => {
    const { node } = n;
    const { operationId } = t.c;
    const { port } = await node.whoConnects();
    await node.installHelper();
    // An address for documentation. Nobody has it. The other servers stay allowed, so this causes no failover.
    await node.helper(operationId, 'firewall.apply', { ssh: { port, from: ['192.0.2.1/32'] }, clients: peers(t, n) });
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
    const { node } = await t.primary();
    await node.installHelper();
    await node.helper(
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
  check: async () => ((await t.receipt('mongodb.import')) ? 'done' : 'not_done'),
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

const dropUser = (t: Tools, key: string, username: string): Step => ({
  key,
  run: () =>
    t.asAdmin(async (m) => {
      if (await userExists(m, username)) await m.command('admin', { dropUser: username, writeConcern: { w: 'majority' } });
    }),
  check: () => t.asAdmin(async (m): Promise<Answer> => ((await userExists(m, username)) ? 'not_done' : 'done')),
});

const prepare = (t: Tools): Step[] => {
  const fresh = () => t.joining;
  return [checkServer(t, fresh), installHelper(t, () => t.targets), prepareSystem(t, fresh), installMongo(t, fresh)];
};
const build = (t: Tools): Step[] => [...prepare(t), firewall(t), configure(t), startReplicaSet(t), accounts(t)];
const finish = (t: Tools, joined = t.joining): Step =>
  local('finish', () => {
    t.c.db.transaction(() => {
      for (const n of joined) t.clusters.setNodeState(n.id, 'member');
      t.clusters.rulesApplied(t.cluster.id);
      t.clusters.setStatus(t.cluster.id, 'ready');
    })();
  });

/** New servers become members. They get a vote only after they have all data. */
const add = (t: Tools): Step[] => {
  const backedUp = () => (t.backups.settings(t.cluster.id)?.state === 'ready' ? t.joining : []);
  return [
    members.check(t), ...prepare(t), firewall(t, 'open-firewall'), configure(t), members.publish(t, 'publish-names'), ...members.join(t),
    backup.installAgent(t, backedUp), backup.connect(t, t.cluster.id, backedUp),
  ];
};

/** Every operation that changes a cluster, with its steps in order. */
export const PLANS = {
  create: (t) => [...build(t), verify(t), limitRoot(t), finish(t)],
  'create-set': (t) => [...build(t), ...members.join(t), verify(t), limitRoot(t), finish(t)],
  grow: (t) => [...add(t), members.publish(t, 'publish-dns'), verify(t), limitRoot(t), finish(t)],
  'replace-member': (t) => [
    ...add(t), ...members.leave(t), members.publish(t, 'publish-dns'), verify(t), limitRoot(t), finish(t),
  ],
  // Another server that did not get so far stays as it is.
  'remove-member': (t) => [
    ...members.leave(t, { needsVote: true }), members.publish(t, 'publish-dns'), verify(t, () => t.targets.filter((n) => n.record.state === 'member')), finish(t, []),
  ],
  switchover: (t) => [members.check(t), members.stepDown(t, 'step-down', t.text('from')), verify(t)],
  recover: (t) => [...members.recover(t), members.publish(t, 'publish-dns'), verify(t), finish(t)],
  'backup-setup': (t) => [
    backup.protect(t),
    installHelper(t, () => t.targets),
    backup.installAgent(t, () => t.targets),
    backup.createAccount(t),
    backup.connect(t, t.cluster.id, () => t.targets),
    backup.run(t, 'first-backup'),
    backup.checkBackup(t),
    limitRoot(t),
    local('finish', () => t.backups.setState(t.cluster.id, 'ready')),
  ],
  'backup-settings': (t) => [backup.protect(t)],
  backup: (t) => [backup.run(t, 'run-backup'), backup.checkBackup(t), backup.keepBackup(t)],
  /** The new database is built first, so it has its own certificate, firewall and accounts. */
  restore: (t) => [
    backup.checkSource(t),
    ...build(t),
    verify(t),
    backup.installAgent(t, () => t.targets),
    backup.createAccount(t),
    backup.connect(t, t.text('sourceId'), () => t.targets),
    backup.restoreData(t),
    backup.ownPasswords(t),
    backup.checkData(t),
    limitRoot(t),
    finish(t),
  ],
  access: (t) => [firewall(t), local('finish', () => t.clusters.rulesApplied(t.cluster.id))],
  'firewall-test': (t) => [each(t, 'lock-out-and-return', () => t.targets, (n) => lockOut(t, n), { oneByOne: true })],
  connections: (t) => [members.restartOneByOne(t)],
  /** A newer helper knows the new version, so it is installed first. */
  update: (t) => [
    members.check(t), installHelper(t, () => t.targets), members.update(t), verify(t),
    local('finish', () => t.clusters.setVersion(t.cluster.id, t.text('version'))),
  ],
  certificate: (t) => [
    issue(t, (number) => t.targets.find((n) => n.record.number === number)?.record.hostname ?? null),
    configure(t, 'install-certificate'),
    loadCertificate(t),
    local('finish', () => certificateInUse(t)),
  ],
  dns: (t) => [
    issue(t, (number) => namesOf(t.cluster.name, t.text('zone')).member(number)),
    configure(t, 'install-certificate'),
    loadCertificate(t),
    members.publish(t, 'publish-dns'),
    renameMembers(t),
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
    ...(t.c.params['lastBackup'] === true
      ? [backup.run(t, 'last-backup'), backup.checkBackup(t), backup.keepBackup(t)]
      : ['last-backup', 'check-backup', 'keep-backup'].map((key) => local(key, () => {}))),
    removeRecords(t),
    stopMongo(t),
    closeFirewall(t),
    local('finish', () => t.clusters.setStatus(t.cluster.id, 'deleted')),
  ],
  /** Empties a server that held a deleted database, so that a new one can use it. */
  'reset-server': (t) => [wipeServer(t), local('finish', () => t.clusters.removeNode(t.text('nodeId')))],
  /** For a server that is gone. Nothing is changed on it. */
  forget: (t) => [removeRecords(t), local('finish', () => t.clusters.setStatus(t.cluster.id, 'deleted'))],
} satisfies Record<string, Plan>;
export type OperationType = keyof typeof PLANS;

export function buildSteps(type: string, context: StepContext): Step[] {
  const plan = (PLANS as Record<string, Plan | undefined>)[type];
  if (!plan) throw new Error(`This version of dbpilot does not know the operation "${type}"`);
  return plan(new Tools(context));
}
