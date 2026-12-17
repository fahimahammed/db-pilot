import { ConnectionLostError, HostKeyMismatchError, type Step } from '@dbpilot/core';
import { recordsFor } from './dns.ts';
import { type SetConfig, type SetMember, wantedVoters, whyNotChange, whyNotReady, whyNotReplace } from './members.ts';
import { isMongoError } from './mongo.ts';
import { configure, configureOn, firewall, stopServer } from './server-steps.ts';
import {
  type Answer, helperStep, INSTALL_MS, isPrimary, local, PRIMARY_WAIT_MS, readConfig, readStatus, type Target, type Tools, waitForPrimary,
} from './tools.ts';

const LOOK_MS = 5_000;
const HEALTHY_WAIT_MS = 5 * 60_000;
/** A copy can take hours, but a server that is silent for so long does not copy. */
const SILENT_MS = 10 * 60_000;
const COMMIT_WAIT_MS = 60_000;
const STEP_DOWN_SECONDS = 60;
const NOT_YET = ['ConfigurationInProgress', 'CurrentConfigNotCommittedYet', 'NewReplicaSetConfigurationIncompatible'];

/**
 * One change of the members, on the primary. MongoDB refuses more than one voting change at once,
 * and the next change before most members know the last one.
 */
export async function reconfigure(t: Tools, change: (config: SetConfig) => void): Promise<void> {
  for (let waited = 0; ; waited += 2_000) {
    try {
      await t.asAdmin(async (m) => {
        const config = await readConfig(m);
        change(config);
        await m.command('admin', { replSetReconfig: { ...config, version: config.version + 1 } });
      });
      return;
    } catch (error) {
      if (!isMongoError(error, ...NOT_YET) || waited >= COMMIT_WAIT_MS) throw error;
    }
    await t.wait(2_000);
  }
}

export async function waitUntilHealthy(t: Tools): Promise<void> {
  for (let waited = 0; ; waited += LOOK_MS) {
    const problem = await t.readSet().then((set) => whyNotChange(set), (error: unknown) => {
      // For some seconds during an election there is no primary to ask.
      if (error instanceof ConnectionLostError && waited < HEALTHY_WAIT_MS) return error.message;
      throw error;
    });
    if (problem === null) return;
    if (waited >= HEALTHY_WAIT_MS) throw new Error(`The database is not healthy again after 5 minutes. ${problem}`);
    await t.wait(LOOK_MS);
  }
}

const leavingOf = (t: Tools): Target | undefined => {
  const { leaving } = t.c.params;
  return typeof leaving === 'string' ? t.target(leaving) : undefined;
};
const inSet = (set: readonly SetMember[], n: Target): SetMember | undefined => set.find((m) => m.id === n.setId);

const whyNotNow = (t: Tools, set: readonly SetMember[]) => whyNotReplace(set, leavingOf(t)?.setId);

async function mustBeHealthy(t: Tools): Promise<SetMember[]> {
  const set = await t.readSet();
  const problem = whyNotNow(t, set);
  if (problem !== null) throw new Error(problem);
  return set;
}

export const check = (t: Tools, key = 'check-members'): Step =>
  local(key, async () => {
    if (t.cluster.zone !== null) zoneOf(t);
    await mustBeHealthy(t);
  });

/** A closed port in the firewall of a provider is the most common problem, and MongoDB would only say "timeout". */
const checkNetwork = (t: Tools): Step =>
  local('check-network', async () => {
    const problems = await Promise.all(t.targets.flatMap((from) =>
      t.targets.filter((to) => to.id !== from.id).map(async (to) => {
        const { address } = to.record;
        for (let attempt = 0; attempt < 3; attempt++) {
          if ((await from.node.exec(`timeout 5 bash -c '</dev/tcp/${address}/27017'`)).code === 0) return null;
          await t.wait(2_000);
        }
        return `${from.serverName} cannot reach ${to.serverName} at ${address}:27017`;
      })));
    const found = problems.filter((p) => p !== null);
    if (found.length > 0) throw new Error(`${found.join('. ')}. Allow this port between the servers in the firewall of your provider, such as a security group`);
  });

/** The members that stay. */
const staying = (t: Tools, set: readonly SetMember[]): SetMember[] => set.filter((m) => m.id !== leavingOf(t)?.setId);
const withoutVote = (t: Tools, set: readonly SetMember[]): SetMember[] => {
  const rest = staying(t, set);
  const wanted = wantedVoters(rest);
  return rest.filter((m) => wanted.includes(m.id) && !m.votes);
};

/** One vote in each change, and only for a server that has all data. */
const giveVotes = (t: Tools): Step => ({
  key: 'give-votes',
  run: async () => {
    for (;;) {
      const [next] = withoutVote(t, await mustBeHealthy(t));
      if (!next) return;
      const problem = whyNotReady(next);
      if (problem !== null) throw new Error(`A server may vote only when it has all data, but ${problem}`);
      await reconfigure(t, (c) => {
        for (const m of c.members) if (m._id === next.id) Object.assign(m, { votes: 1, priority: 1 });
      });
      await waitUntilReady(t);
    }
  },
  check: async () => (withoutVote(t, await t.readSet()).length === 0 ? 'done' : 'not_done'),
});

export const join = (t: Tools): Step[] => [
  checkNetwork(t),
  {
    key: 'join-without-vote',
    run: async () => {
      const known = await t.readSet();
      for (const n of t.joining) {
        if (inSet(known, n)) continue;
        await reconfigure(t, (c) => {
          if (!c.members.some((m) => m._id === n.setId)) c.members.push({ _id: n.setId, host: n.host, priority: 0, votes: 0 });
        });
      }
    },
    check: async () => {
      const set = await t.readSet();
      return t.joining.every((n) => inSet(set, n)) ? 'done' : 'not_done';
    },
  },
  {
    key: 'copy-data',
    run: async () => {
      for (let silent = 0; ;) {
        const set = await t.readSet();
        const joining = t.joining.map((n) => inSet(set, n)).filter((m) => m !== undefined);
        if (joining.every((m) => whyNotReady(m) === null)) return;
        const away = joining.filter((m) => m.state === 'away');
        silent = away.length > 0 ? silent + LOOK_MS : 0;
        if (silent >= SILENT_MS) throw new Error(`${away.map(whyNotReady).join(', ')}. Look at MongoDB on that server, then continue`);
        await t.wait(LOOK_MS);
      }
    },
    check: async () => {
      const set = await t.readSet();
      return t.joining.map((n) => inSet(set, n)).every((m) => m && whyNotReady(m) === null) ? 'done' : 'not_done';
    },
  },
  giveVotes(t),
];

/** Like `waitUntilHealthy`, but the server that is being replaced may be broken. */
async function waitUntilReady(t: Tools): Promise<void> {
  for (let waited = 0; ; waited += LOOK_MS) {
    const problem = whyNotNow(t, await t.readSet());
    if (problem === null) return;
    if (waited >= HEALTHY_WAIT_MS) throw new Error(problem);
    await t.wait(LOOK_MS);
  }
}

/** MongoDB hands over to the secondary that has the newest data. Nothing is restarted. */
export const stepDown = (t: Tools, key: string, nodeId: string): Step => {
  const from = t.target(nodeId);
  const isStill = async () => (await t.primary()).id === from.id;
  return {
    key,
    run: async () => {
      if (!(await isStill())) return;
      await t.on(from, t.admin, async (m) =>
        void (await m.command('admin', { replSetStepDown: STEP_DOWN_SECONDS, secondaryCatchUpPeriodSecs: 10 })));
      for (let waited = 0; waited < PRIMARY_WAIT_MS; waited += 1_000) {
        const now = await t.primary().catch((error: unknown) => {
          if (error instanceof ConnectionLostError) return undefined;
          throw error;
        });
        if (now && now.id !== from.id) return;
        await t.wait(1_000);
      }
    },
    check: async () => ((await isStill()) ? 'not_done' : 'done'),
  };
};

/** With `needsVote`, the servers that stay get the votes that are missing without the old one. */
export const leave = (t: Tools, { needsVote = false } = {}): Step[] => {
  const leaving = t.target(t.text('leaving'));
  const gone = t.c.params['gone'] === true;
  const stop = stopServer(t, leaving);
  const handOver = stepDown(t, 'move-primary', leaving.id);
  return [
    check(t, 'check-removal'),
    ...(needsVote ? [giveVotes(t)] : []),
    handOver,
    {
      key: 'remove-from-set',
      run: async () => {
        if (!inSet(await mustBeHealthy(t), leaving)) return;
        await reconfigure(t, (c) => { c.members = c.members.filter((m) => m._id !== leaving.setId); });
      },
      check: async () => (inSet(await t.readSet(), leaving) ? 'not_done' : 'done'),
    },
    gone ? local(stop.key, () => {}) : stop,
    local('forget-old-server', () => t.clusters.setNodeState(leaving.id, 'removed')),
    firewall(t),
    configure(t, 'update-names'),
  ];
};

/**
 * For changes that restart MongoDB: one server at a time, each healthy again before the next, and the primary last,
 * after it handed over. Stops at the first server that does not come back, so the others stay as they were.
 */
export const restartOneByOne = (t: Tools, key = 'configure-mongodb', stepOn: (n: Target) => Step = (n) => configureOn(t, n)): Step => {
  const steps = () => t.targets.map((n) => ({ n, step: stepOn(n) }));
  return {
    key,
    run: async () => {
      if (t.targets.length === 1) return stepOn(t.first).run();
      for (;;) {
        const pending: ReturnType<typeof steps> = [];
        for (const s of steps()) if ((await s.step.check()) !== 'done') pending.push(s);
        if (pending.length === 0) return;
        const set = await t.readSet();
        const problem = whyNotChange(set);
        if (problem !== null) throw new Error(problem);
        const primary = await t.primary();
        const next = pending.find((p) => p.n.id !== primary.id) ?? pending[0];
        if (!next) return;
        if (next.n.id === primary.id && set.filter((m) => m.votes).length > 2) await stepDown(t, 'step-down', primary.id).run();
        await next.step.run();
        await waitUntilHealthy(t);
      }
    },
    check: async () => {
      const answers = await Promise.all(steps().map((s) => s.step.check()));
      return answers.every((a) => a === 'done') ? 'done' : 'not_done';
    },
  };
};

/** The program that runs counts, not the package: a new package is used only after a restart. */
const runningVersion = (t: Tools, n: Target): Promise<string> =>
  t.on(n, t.admin, async (m) => String((await m.command('admin', { buildInfo: 1 }))['version']));

/** The new packages are installed while MongoDB runs. Only the restart stops it, for some seconds. */
export const update = (t: Tools): Step => {
  const version = t.text('version');
  return restartOneByOne(t, 'update-mongodb', (n) => {
    const install = helperStep(n, 'install-mongodb', 'mongodb.install', { version }, INSTALL_MS);
    const restart = configureOn(t, n);
    return {
      key: 'update-mongodb',
      run: async () => {
        if ((await install.check()) !== 'done') await install.run();
        await restart.run();
      },
      check: async () => ((await runningVersion(t, n)) === version ? 'done' : 'not_done'),
    };
  });
};

function zoneOf(t: Tools) {
  const { api, zone, zoneId } = t.cloudflare();
  if (zone !== (t.c.params['zone'] ?? t.cluster.zone)) throw new Error('The DNS zone was changed in the meantime. Save the Cloudflare settings of the old zone again');
  return { api, zone, zoneId };
}

/** Only for a database with names. New members are resolvable before they join, but applications start with complete ones. */
export const publish = (t: Tools, key: 'publish-names' | 'publish-dns'): Step => {
  const hasNames = () => t.c.params['zone'] !== undefined || t.cluster.zone !== null;
  const wanted = async (zone: string) => {
    const list = t.targets.map(({ record }) => ({ ...record, isListed: key === 'publish-dns' || record.state === 'member' }));
    return recordsFor(t.cluster.name, zone, list, (await t.primary()).record.publicAddress);
  };
  return {
    key,
    run: async () => {
      if (!hasNames()) return;
      const { api, zone, zoneId } = zoneOf(t);
      await api.publish(zoneId, await wanted(zone), t.mark);
    },
    check: async () => {
      if (!hasNames()) return 'done';
      const { api, zone, zoneId } = zoneOf(t);
      return (await api.isPublished(zoneId, await wanted(zone), t.mark)) ? 'done' : 'not_done';
    },
  };
};

/**
 * Makes a database of one member out of the only server that is left. Writes that only the others had
 * are lost, so a person starts this, after typing the name of the database. Nothing else in dbpilot
 * may force a configuration.
 */
export const recover = (t: Tools): Step[] => {
  const survivor = t.target(t.text('survivor'));
  const others = () => t.clusters.members(t.cluster.id).filter((n) => n.id !== survivor.id);
  return [
    local('check-others-are-gone', async () => {
      for (const n of others().filter((o) => o.state === 'member')) {
        const other = t.target(n.id);
        const answers = await other.node.session().then(() => true, (error: unknown) => {
          // Another computer has the address now, so the old server is gone.
          if (error instanceof ConnectionLostError || error instanceof HostKeyMismatchError) return false;
          throw error;
        });
        if (answers) {
          throw new Error(`${other.serverName} answers, so nothing was changed. Start MongoDB on it, and the database repairs itself without losing data`);
        }
      }
      await t.on(survivor, t.admin, async (m) => {
        const status = await readStatus(m);
        if (status.members.some((s) => s.state === 1 && s.health === 1)) throw new Error('The database has a primary, so it needs no recovery');
        if (status.members.find((s) => s.self)?.state !== 2) throw new Error(`The data on ${survivor.serverName} is not complete, so it cannot take over. Restore a backup`);
      });
    }),
    // Before the change: a server that comes back must never reach this one again.
    firewall(t, 'lock-others-out'),
    {
      key: 'force-one-member',
      run: () =>
        t.on(survivor, t.admin, async (m) => {
          const config = await readConfig(m);
          const own = config.members.find((c) => c._id === survivor.setId);
          if (!own) throw new Error(`${survivor.serverName} is not part of the replica set`);
          if (config.members.length > 1) {
            const alone = { ...config, version: config.version + 1, members: [{ ...own, votes: 1, priority: 1 }] };
            await m.command('admin', { replSetReconfig: alone, force: true });
          }
          await waitForPrimary(t, m);
        }),
      check: () =>
        t.on(survivor, t.admin, async (m): Promise<Answer> =>
          ((await readConfig(m)).members.length === 1 && (await isPrimary(m, t.cluster.name)) ? 'done' : 'not_done')),
    },
    local('forget-others', () => {
      for (const n of others()) t.clusters.setNodeState(n.id, 'removed');
    }),
    configure(t, 'update-names'),
  ];
};
