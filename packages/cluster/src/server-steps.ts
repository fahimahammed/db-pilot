import { collectFacts, ConnectionLostError, evaluatePreflight, type Step } from '@dbpilot/core';
import { argsHash } from './node.ts';
import { each, helperStep, INSTALL_MS, local, MINUTE, secretContext, type Target, type Tools } from './tools.ts';

const preflight = (n: Target): Step =>
  local('check-server', async () => {
    const problems = evaluatePreflight(await collectFacts(await n.node.session())).filter((f) => f.level === 'block');
    if (problems.length > 0) throw new Error(problems.map((p) => p.message).join(' '));
  });

const helperOf = ({ node }: Target): Step => ({
  key: 'install-helper',
  run: async () => {
    await node.installHelper();
    if (!(await node.helperIsCurrent())) {
      throw new Error(
        'The helper on this server is from an older dbpilot, and the login user has no full sudo to replace it. ' +
        'Give it full sudo again with section B of docs/04-setup-guide.md, then continue. dbpilot takes it away again at the end.',
      );
    }
  },
  check: async () => ((await node.helperIsCurrent()) ? 'done' : 'not_done'),
});

const mongoOn = (t: Tools, n: Target): Step => {
  const step = helperStep(n, 'install-mongodb', 'mongodb.install', { version: t.cluster.version }, INSTALL_MS);
  return {
    ...step,
    check: async () => {
      const installed = (await n.node.status()).packages['percona-server-mongodb-server'] ?? '';
      return installed.startsWith(t.cluster.version) ? step.check() : 'not_done';
    },
  };
};

/** The other servers of the database, as the firewall of this one sees them. */
export const peers = (t: Tools, n: Target): string[] =>
  t.targets.filter((other) => other.id !== n.id).map((other) => `${other.record.address}/32`);

async function firewallArgs(t: Tools, n: Target, closed: boolean) {
  const { controller, port } = await n.node.whoConnects();
  const rules = t.clusters.rules(t.c.cluster.id).filter((r) => r.state !== 'deleting');
  const networks = (purpose: 'database' | 'ssh') =>
    rules.filter((r) => r.purpose === purpose).flatMap((r) => r.resolved);
  const unique = (list: string[]) => [...new Set(list)].sort();
  return {
    ssh: { port, from: unique([controller, ...networks('ssh')]) },
    clients: closed ? [] : unique([...networks('database'), ...peers(t, n)]),
  };
}

/** New rules stay only when a new connection can confirm them. The helper undoes them after 60 seconds. */
const firewallOn = (t: Tools, n: Target, closed = false): Step => ({
  key: 'firewall',
  run: async () => {
    const { node } = n;
    await node.installHelper();
    const args = await firewallArgs(t, n, closed);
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
    const { receipts, firewall: state } = await n.node.status();
    if (state.rollbackPending) throw new ConnectionLostError('New firewall rules wait to be confirmed or undone');
    const wanted = argsHash(await firewallArgs(t, n, closed));
    return state.loaded && receipts['firewall.apply']?.argsSha256 === wanted ? 'done' : 'not_done';
  },
});

function configureArgs(t: Tools, n: Target) {
  const { id, name, caCertificate, maxConnections } = t.cluster;
  const { address, hostname, certificate, keySealed, id: nodeId } = n.record;
  const hosts = t.targets.flatMap(({ id: other, record }) =>
    (other === nodeId || record.hostname === null ? [] : [{ address: record.address, hostname: record.hostname }]));
  const key = t.c.keys.unseal(keySealed, secretContext.nodeKey(nodeId));
  return {
    clusterId: id, replicaSet: name, address, hostname: hostname ?? '',
    ca: caCertificate, certificate: certificate + key, maxConnections,
    // A helper from before several members does not know this field.
    ...(hosts.length > 0 && { hosts }),
  };
}

export const configureOn = (t: Tools, n: Target): Step => ({
  key: 'configure',
  run: () => n.helper('mongodb.configure', configureArgs(t, n), 10 * MINUTE),
  check: async () => {
    const { receipts, mongod } = await n.node.status();
    if (receipts['mongodb.configure']?.argsSha256 !== argsHash(configureArgs(t, n))) return 'not_done';
    return mongod.active === 'active' && mongod.enabled === 'enabled' ? 'done' : 'not_done';
  },
});

export const verify = (t: Tools, pick: Pick = () => t.targets): Step =>
  each(t, 'verify', pick, (n) => local('verify', async () => {
    const { firewall: rules } = await n.node.status();
    if (!rules.loaded) throw new Error('The firewall is not active');
    await t.on(n, t.admin, async (m) => {
      const hello = await m.command('admin', { hello: 1 });
      const isAlone = t.targets.length === 1;
      const works = hello['isWritablePrimary'] === true || (!isAlone && hello['secondary'] === true);
      if (hello['setName'] !== t.cluster.name || !works) {
        throw new Error(isAlone ? 'The database has no primary' : 'This server is not a healthy member of the database');
      }
      if (!sameCertificate(await m.shownCertificate(), n.record.certificate)) {
        throw new Error('MongoDB shows another certificate than the one that dbpilot made');
      }
    });
    const open = await t.on(n, null, (m) => m.command('admin', { listDatabases: 1 })).then(() => true, (error: unknown) => {
      if (error instanceof ConnectionLostError) throw error;
      return false;
    });
    if (open) throw new Error('MongoDB answers without a login');
  }));

const limitOn = ({ node }: Target): Step => ({
  key: 'limit-root-access',
  run: async () => {
    if (await node.hasFullRoot()) await node.removeFullRoot();
  },
  check: async () => ((await node.hasFullRoot()) ? 'not_done' : 'done'),
});

export const sameCertificate = (a: string, b: string): boolean => a.replace(/\s/g, '') === b.replace(/\s/g, '');

/** A server where the creation stopped early has nothing to stop. */
const onlyWithHelper = (n: Target, step: Step): Step => ({
  key: step.key,
  run: async () => {
    if (await n.node.hasHelper()) await step.run();
  },
  check: async () => ((await n.node.hasHelper()) ? step.check() : 'done'),
});

const closeOn = (t: Tools, n: Target): Step => {
  const step = firewallOn(t, n, true);
  const neverOpened = async () => (await n.node.status()).receipts['firewall.apply'] === undefined;
  return onlyWithHelper(n, {
    key: step.key,
    run: async () => {
      if (!(await neverOpened())) await step.run();
    },
    check: async () => ((await neverOpened()) ? 'done' : step.check()),
  });
};

const retireOn = (n: Target): Step => onlyWithHelper(n, helperStep(n, 'stop-mongodb', 'mongodb.retire', {}, 5 * MINUTE));

type Pick = () => Target[];
export const checkServer = (t: Tools, pick: Pick): Step => each(t, 'check-server', pick, preflight);
export const installHelper = (t: Tools, pick: Pick): Step => each(t, 'install-helper', pick, helperOf);
export const prepareSystem = (t: Tools, pick: Pick): Step =>
  each(t, 'prepare-system', pick, (n) => helperStep(n, 'prepare-system', 'system.prepare', {}, INSTALL_MS));
export const installMongo = (t: Tools, pick: Pick): Step => each(t, 'install-mongodb', pick, (n) => mongoOn(t, n));
export const firewall = (t: Tools, key = 'set-firewall'): Step => each(t, key, () => t.targets, (n) => firewallOn(t, n));
/** Without a restart of MongoDB, unless it does not run yet or its connection limit is new. */
export const configure = (t: Tools, key = 'configure-mongodb'): Step => each(t, key, () => t.targets, (n) => configureOn(t, n));
export const limitRoot = (t: Tools): Step => each(t, 'limit-root-access', () => t.targets, limitOn);
export const stopMongo = (t: Tools): Step => each(t, 'stop-mongodb', () => t.targets, retireOn);
export const closeFirewall = (t: Tools): Step => each(t, 'close-firewall', () => t.targets, (n) => closeOn(t, n));

/** For a server that leaves the database. Its data stays on it. */
export const stopServer = (t: Tools, n: Target): Step => {
  const steps = [retireOn(n), closeOn(t, n)];
  const isDone = async () => (await Promise.all(steps.map((s) => s.check()))).every((a) => a === 'done');
  return {
    key: 'stop-old-server',
    run: async () => {
      for (const step of steps) if ((await step.check()) !== 'done') await step.run();
    },
    check: async () => ((await isDone()) ? 'done' : 'not_done'),
  };
};
