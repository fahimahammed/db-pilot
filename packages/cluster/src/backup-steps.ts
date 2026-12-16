import { Archive, type BaseBackup, compareTime, restorable } from '@dbpilot/backup';
import { collectFacts, type Step } from '@dbpilot/core';
import { type BackupSettings, SqliteOperationStore } from '@dbpilot/store';
import type { Mongo } from './mongo.ts';
import { argsHash } from './node.ts';
import { openStorage, protectStorage } from './storage.ts';
import {
  type Accounts, ADMIN, BACKUP, each, helperStep, INSTALL_MS, isReservedUser, local, MINUTE, MONITOR, MONITOR_ROLES, saveUser,
  secretContext, type Target, type Tools, userExists, waitForPrimary,
} from './tools.ts';

export const PBM_VERSION = '2.17.1';
const DAY_MS = 24 * 60 * MINUTE;
const BACKUP_ROLE = 'dbpilotBackup';
const GB = 1024 ** 3;

function settingsOf(t: Tools, ownerId: string): BackupSettings {
  const settings = t.backups.settings(ownerId);
  if (!settings) throw new Error('This database has no backup storage');
  return settings;
}

function storageOf(t: Tools, ownerId: string) {
  const settings = settingsOf(t, ownerId);
  const storage = openStorage(t.c, settings);
  t.c.secrets.push(...Object.values(storage.secrets).filter((s) => s !== null));
  return { ...storage, settings };
}

/** Also after a change of the retention or of the kept backups. */
async function lock(t: Tools): Promise<void> {
  const { settings } = storageOf(t, t.cluster.id);
  t.backups.setProtected(t.cluster.id, await protectStorage({ ...t.c, wait: t.wait }, settings));
}
export const protect = (t: Tools): Step => local('protect-storage', () => lock(t));

export const installAgent = (t: Tools, pick: () => Target[]): Step =>
  each(t, 'install-backup-agent', pick, (n) => helperStep(n, 'install-backup-agent', 'backup.install', { version: PBM_VERSION }, INSTALL_MS));

function backupPassword(t: Tools): string {
  const { backup } = t.accounts();
  if (!backup) throw new Error('This database has no backup account');
  return backup;
}

/** Percona Backup for MongoDB needs these wide permissions. Nothing else uses this account. */
export const createAccount = (t: Tools): Step => ({
  key: 'create-backup-account',
  run: () =>
    t.asAdmin(async (m) => {
      const { roles } = (await m.command('admin', { rolesInfo: BACKUP_ROLE })) as unknown as { roles: unknown[] };
      await m.command('admin', {
        ...(roles.length > 0 ? { updateRole: BACKUP_ROLE } : { createRole: BACKUP_ROLE }),
        privileges: [{ resource: { anyResource: true }, actions: ['anyAction'] }], roles: [], writeConcern: { w: 'majority' },
      });
      // It writes the clock that proves a restored second.
      await saveUser(m, MONITOR, t.accounts().monitor, [...MONITOR_ROLES, { role: 'readWrite', db: 'dbpilot' }]);
      await saveUser(m, BACKUP, backupPassword(t),
        [BACKUP_ROLE, 'readWrite', 'backup', 'clusterMonitor', 'restore'].map((role) => ({ role, db: 'admin' })));
    }),
  check: async () => ((await t.canLogIn(BACKUP, backupPassword(t))) ? 'done' : 'not_done'),
});

/** With the storage of another database, only for reading: it must never get this one's oplog. */
export const connect = (t: Tools, ownerId: string, pick: () => Target[]): Step =>
  // One by one, because each of them writes the same settings into the database.
  each(t, 'connect-storage', pick, (n) => connectOne(t, ownerId, n), { oneByOne: true });

const connectOne = (t: Tools, ownerId: string, n: Target): Step => {
  const args = () => {
    const { endpoint, region, bucket, prefix, accessKeyId } = settingsOf(t, ownerId);
    const { secretAccessKey } = storageOf(t, ownerId).secrets;
    return {
      password: backupPassword(t), archive: ownerId === t.cluster.id,
      storage: { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey },
      // Agents of other servers may come later. A single server has none, and its helper may be older.
      ...(t.targets.length > 1 && { member: n.host }),
    };
  };
  return {
    key: 'connect-storage',
    run: () => n.helper('backup.connect', args(), 30 * MINUTE),
    check: async () => {
      const { receipts, backup } = await n.node.status();
      return receipts['backup.connect']?.argsSha256 === argsHash(args()) && backup?.active === 'active' ? 'done' : 'not_done';
    },
  };
};

export const run = (t: Tools, key: string): Step => ({
  key,
  // PBM itself chooses the server that makes it, and prefers a secondary.
  run: async () => (await t.primary()).helper('backup.run', {}, DAY_MS),
  check: async () => ((await t.receipt('backup.run')) ? 'done' : 'not_done'),
});

/** "PBM said so" is not enough: the files are looked for in the storage. */
export const checkBackup = (t: Tools): Step =>
  local('check-backup', async () => {
    const receipt = await t.receipt('backup.run');
    if (!receipt?.result) throw new Error('The server does not know the name of the backup');
    const { bucket, settings } = storageOf(t, t.cluster.id);
    const { backups } = await new Archive(bucket, settings.prefix).refresh();
    const made = backups.find((b) => b.name === receipt.result);
    const { objects } = await bucket.list(`${settings.prefix}/${receipt.result}/`);
    if (made?.status !== 'done' || made.replicaSet !== t.cluster.name || objects.length === 0) {
      throw new Error(`The backup ${receipt.result} is not complete in the storage`);
    }
    const { label, keep, lastBackup } = t.c.params;
    t.backups.saveBackup({
      clusterId: t.cluster.id, name: made.name, keep: keep === true || lastBackup === true,
      label: typeof label === 'string' ? label : lastBackup === true ? 'Last backup' : '',
      requestedBy: new SqliteOperationStore(t.c.db).get(t.c.operationId).requestedBy,
    });
  });

export const keepBackup = (t: Tools): Step =>
  local('keep-backup', async () => {
    if (t.c.params['keep'] === true || t.c.params['lastBackup'] === true) await lock(t);
  });

const atSeconds = (time: string): number => Date.parse(`${time}Z`) / 1000;

/** The backup that PBM will start from, or a reason why this cannot be restored. */
async function baseOf(t: Tools): Promise<BaseBackup> {
  const { bucket, settings } = storageOf(t, t.text('sourceId'));
  const { backups, chunks } = await new Archive(bucket, settings.prefix).refresh();
  const good = backups.filter((b) => b.status === 'done').sort((a, b) => compareTime(b.lastWrite, a.lastWrite));
  const name = t.text('backup');
  if (name !== '') {
    const chosen = good.find((b) => b.name === name);
    if (!chosen) throw new Error(`The backup ${name} cannot be restored, because it is not complete in the storage`);
    return chosen;
  }
  const wanted = atSeconds(t.text('time'));
  const inside = restorable(backups, chunks).ranges.some(({ from, to }) => wanted >= from && wanted <= to);
  const base = good.find((b) => b.lastWrite.t < wanted);
  if (!inside || !base) throw new Error(`${t.text('time')} UTC cannot be restored. Choose a time that the Backups page shows`);
  return base;
}

/** Before anything on the new server is changed. */
export const checkSource = (t: Tools): Step =>
  local('check-source', async () => {
    const base = await baseOf(t);
    if (base.mongodb !== t.cluster.version) {
      throw new Error(`This backup is from MongoDB ${base.mongodb}, and the new database would have ${t.cluster.version}`);
    }
    const { diskFreeGb } = await collectFacts(await t.first.node.session());
    // The data, its oplog and the files that PBM makes meanwhile.
    const neededGb = Math.ceil((base.uncompressed * 1.3) / GB);
    if (!(diskFreeGb >= neededGb)) throw new Error(`The data needs about ${neededGb} GB, and the new server has ${diskFreeGb} GB free`);
  });

export const restoreData = (t: Tools): Step => {
  const args = async () => ({
    from: (await baseOf(t)).replicaSet, to: t.cluster.name, time: t.text('time'), backup: t.text('backup'),
  });
  return {
    key: 'restore-data',
    run: async () => t.first.helper('backup.restore', await args(), DAY_MS),
    check: async () => ((await t.receipt('backup.restore')) ? 'done' : 'not_done'),
  };
};

interface FoundUser {
  user: string;
  roles: { role: string; db: string }[];
}
const list = async (m: Mongo, database: string, command: object): Promise<{ name: string; type?: string }[]> =>
  ((await m.command(database, { ...command, cursor: { batchSize: 100_000 } }))['cursor'] as { firstBatch: { name: string; type?: string }[] }).firstBatch;

/** The restored data still has the passwords of the source, and names its storage. */
export const ownPasswords = (t: Tools): Step => {
  const own = t.accounts();
  return {
    key: 'own-passwords',
    run: async () => {
      const source = t.clusters.get(t.text('sourceId'));
      const old = JSON.parse(t.c.keys.unseal(source.accountsSealed, secretContext.accounts(source.id))) as Accounts;
      t.c.secrets.push(...Object.values(old));
      const password = (await t.canLogIn(ADMIN, own.admin)) ? own.admin : old.admin;
      await t.as({ username: ADMIN, password }, async (m) => {
        await waitForPrimary(t, m);
        for (const { name } of await list(m, 'admin', { listCollections: 1, nameOnly: true })) {
          if (name.startsWith('pbm')) await m.command('admin', { drop: name, writeConcern: { w: 'majority' } });
        }
        if (await userExists(m, BACKUP)) await m.command('admin', { dropUser: BACKUP, writeConcern: { w: 'majority' } });
        await saveUser(m, MONITOR, own.monitor, MONITOR_ROLES);
        // Last, because its new password says that everything above is done.
        await saveUser(m, ADMIN, own.admin, [{ role: 'root', db: 'admin' }]);
      });
    },
    check: async () => ((await t.canLogIn(ADMIN, own.admin)) ? 'done' : 'not_done'),
  };
};

const SYSTEM_DATABASES = ['admin', 'config', 'local', 'dbpilot'];

/** Only after this does a restore count as a proof. */
export const checkData = (t: Tools): Step =>
  local('check-data', () =>
    t.asAdmin(async (m) => {
      await waitForPrimary(t, m);
      const { cursor } = (await m.command('dbpilot', { find: 'markers', filter: { _id: 'clock' }, limit: 1 })) as unknown as
        { cursor: { firstBatch: { at?: Date }[] } };
      const marker = cursor.firstBatch[0]?.at;
      const time = t.text('time');
      if (marker && time !== '' && marker.getTime() >= (atSeconds(time) + 1) * 1000) {
        throw new Error(`The restored data has changes from after the chosen time (${marker.toISOString()}). Do not use it`);
      }
      const report = { collections: 0, documents: 0, indexes: 0, users: 0, marker: marker?.toISOString() ?? null };
      const { databases } = (await m.command('admin', { listDatabases: 1, nameOnly: true })) as unknown as { databases: { name: string }[] };
      for (const { name } of databases.filter((d) => !SYSTEM_DATABASES.includes(d.name))) {
        for (const collection of await list(m, name, { listCollections: 1 })) {
          if (collection.type === 'view' || collection.name.startsWith('system.')) continue;
          report.collections++;
          report.documents += Number((await m.command(name, { count: collection.name }))['n']);
          report.indexes += (await list(m, name, { listIndexes: collection.name })).length;
        }
      }
      const { users } = (await m.command('admin', { usersInfo: 1 })) as unknown as { users: FoundUser[] };
      for (const { user, roles } of users.filter((u) => !isReservedUser(u.user))) {
        report.users++;
        const [only] = roles;
        // Others were made by hand. They work, but dbpilot does not manage them.
        if (roles.length === 1 && only && (only.role === 'read' || only.role === 'readWrite')) {
          t.clusters.adoptUser({ clusterId: t.cluster.id, username: user, database: only.db, role: only.role });
        }
      }
      t.backups.finishRestore(t.c.operationId, t.c.now(), report);
    }));
