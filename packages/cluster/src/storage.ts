import { checkEndpoint, isOwnAddress, lockRules, proveLock, R2Locks, r2Account, S3Bucket, testAccess } from '@dbpilot/backup';
import { ConflictError } from '@dbpilot/core';
import { type BackupSettings, BackupStore, ClusterStore, CONTROLLER } from '@dbpilot/store';
import { type Accounts, secretContext } from './tools.ts';
import { newPassword } from './create.ts';
import { type ClusterDeps, planOperation } from './worker.ts';

export interface NewStorage {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** For the bucket locks of R2. Only the controller gets it. */
  token: string | null;
  retentionDays: number;
  startMinute: number;
}
interface StorageSecrets {
  secretAccessKey: string;
  token: string | null;
}
type Deps = Pick<ClusterDeps, 'db' | 'keys' | 'fetch'>;

export function openStorage({ keys, fetch }: Pick<Deps, 'keys' | 'fetch'>, settings: BackupSettings) {
  const secrets = JSON.parse(keys.unseal(settings.secretsSealed, secretContext.storage(settings.ownerId))) as StorageSecrets;
  const { endpoint, region, bucket, accessKeyId } = settings;
  return {
    secrets,
    bucket: new S3Bucket({ endpoint, region, bucket, accessKeyId, secretAccessKey: secrets.secretAccessKey }, fetch),
    locks: secrets.token === null ? null : new R2Locks({ endpoint, bucket, token: secrets.token }, fetch),
  };
}

/** Uses the storage once, and returns the input in its normal form. Nothing is saved. */
export async function checkStorage(
  { resolve, fetch }: Pick<ClusterDeps, 'resolve' | 'fetch'>,
  input: NewStorage,
  prefix = 'dbpilot-test',
): Promise<NewStorage> {
  const endpoint = checkEndpoint(input.endpoint);
  const { hostname } = new URL(endpoint);
  const addresses = /^[\d.]+$|^\[/.test(hostname) ? [] : await resolve(hostname);
  if (addresses.some(isOwnAddress)) throw new Error('The storage cannot be on the control server itself');
  if (r2Account(endpoint)) {
    if (input.token === null) throw new Error('Cloudflare R2 needs an API token, so that dbpilot can lock the backups');
    await new R2Locks({ endpoint, bucket: input.bucket, token: input.token }, fetch).isApplied([]);
  }
  await testAccess(new S3Bucket({ ...input, endpoint }, fetch), prefix);
  return { ...input, endpoint, token: r2Account(endpoint) ? input.token : null };
}

/** Returns false when the owner of an S3 bucket has not turned on Object Lock. R2 must accept the locks. */
export async function protectStorage(
  deps: Deps & Pick<ClusterDeps, 'wait'>,
  settings: BackupSettings,
): Promise<boolean> {
  const { bucket, locks } = openStorage(deps, settings);
  const { prefix, retentionDays, ownerId } = settings;
  if (!locks) return ((await bucket.objectLockDays()) ?? 0) >= retentionDays;
  const kept = new BackupStore(deps.db).kept(ownerId);
  const rules = lockRules(prefix, retentionDays, kept);
  if (!(await locks.isApplied(rules))) await locks.apply(rules);
  await proveLock(bucket, `${prefix}/2`, deps.wait);
  return true;
}

function save({ db, keys }: Pick<Deps, 'db' | 'keys'>, ownerId: string, prefix: string, input: NewStorage): void {
  const { secretAccessKey, token, ...rest } = input;
  const secrets: StorageSecrets = { secretAccessKey, token };
  new BackupStore(db).saveSettings({
    ...rest, ownerId, prefix, kind: r2Account(input.endpoint) ? 'r2' : 's3',
    secretsSealed: keys.seal(JSON.stringify(secrets), secretContext.storage(ownerId)),
  });
}

/** `input` comes from checkStorage. */
export function planBackupSetup(deps: Pick<ClusterDeps, 'db' | 'keys'>, clusterId: string, input: NewStorage, requestedBy: string): string {
  const { db, keys } = deps;
  const clusters = new ClusterStore(db);
  const backups = new BackupStore(db);
  return db.transaction(() =>
    planOperation(deps, clusterId, 'backup-setup', requestedBy, () => {
      const cluster = clusters.get(clusterId);
      const old = backups.settings(clusterId);
      const moved = old && (old.endpoint !== input.endpoint || old.bucket !== input.bucket);
      if (moved && backups.backups(clusterId).length > 0) {
        throw new ConflictError(`The backups of this database stay in the bucket ${old.bucket}. In another bucket, the older ones would be lost from view`);
      }
      save(deps, clusterId, `${cluster.name}-${clusterId.slice(0, 8)}`, input);
      const accounts = JSON.parse(keys.unseal(cluster.accountsSealed, secretContext.accounts(clusterId))) as Accounts;
      accounts.backup ??= newPassword();
      clusters.setAccounts(clusterId, keys.seal(JSON.stringify(accounts), secretContext.accounts(clusterId)));
      return undefined;
    }))();
}

export const CONTROLLER_PREFIX = 'controller';

/** For backups of the controller. `input` comes from checkStorage. Call activateControllerStorage next. */
export const saveControllerStorage = (deps: Pick<Deps, 'db' | 'keys'>, input: NewStorage): void =>
  save(deps, CONTROLLER, CONTROLLER_PREFIX, input);

export async function activateControllerStorage(deps: Deps & Pick<ClusterDeps, 'wait'>): Promise<void> {
  const store = new BackupStore(deps.db);
  const settings = store.settings(CONTROLLER);
  if (!settings) throw new Error('The controller has no backup storage');
  store.setProtected(CONTROLLER, await protectStorage(deps, settings));
  store.setState(CONTROLLER, 'ready');
}
