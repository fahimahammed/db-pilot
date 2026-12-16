import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { lockSeconds, S3Bucket, StorageError } from '@dbpilot/backup';
import { safeText } from '@dbpilot/core';
import { BackupStore, CONTROLLER, KeyRing } from '@dbpilot/store';
import { CONTROLLER_PREFIX, type NewStorage, openStorage } from './storage.ts';
import type { ClusterDeps } from './worker.ts';

const SUFFIX = '.dbpilot';
/** The colons of the time are replaced, so that the name also works as a file name. */
const nameOf = (ms: number): string => `${CONTROLLER_PREFIX}/${new Date(ms).toISOString().replaceAll(':', '-')}${SUFFIX}`;
const FILE = new RegExp(`^${CONTROLLER_PREFIX}/(\\d{4}-\\d\\d-\\d\\dT\\d\\d)-(\\d\\d)-(\\d\\d\\.\\d{3}Z)\\${SUFFIX}$`);
const timeOf = (key: string): number => Date.parse(key.replace(FILE, '$1:$2:$3'));

export interface ControllerBackupState {
  /** The last copy that this process saved. */
  lastAt: number | null;
  problem: string | null;
}

/** Saves dbpilot's own database, every hour and after each operation (FR-05). */
export class ControllerBackup {
  readonly #deps: Pick<ClusterDeps, 'db' | 'keys' | 'now' | 'fetch'>;
  #state: ControllerBackupState = { lastAt: null, problem: null };
  #running: Promise<ControllerBackupState> | undefined;
  #next: Promise<ControllerBackupState> | undefined;

  constructor(deps: Pick<ClusterDeps, 'db' | 'keys' | 'now' | 'fetch'>) {
    this.#deps = deps;
  }

  state(): ControllerBackupState {
    return this.#state;
  }

  /** Requests during a run share one more run, because that one already has their changes. */
  run(): Promise<ControllerBackupState> {
    if (this.#running) {
      return (this.#next ??= this.#running.then(() => {
        this.#next = undefined;
        return this.run();
      }));
    }
    this.#running = this.#save().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #save(): Promise<ControllerBackupState> {
    const { db, keys, now } = this.#deps;
    const settings = new BackupStore(db).settings(CONTROLLER);
    if (settings?.state !== 'ready') return this.#state;
    const at = now();
    try {
      const { bucket } = openStorage(this.#deps, settings);
      const sealed = keys.sealSnapshot(await promisify(gzip)(db.serialize()));
      await bucket.put(nameOf(at), sealed);
      this.#state = { lastAt: at, problem: null };
      await this.#expire(bucket, at - lockSeconds(settings.retentionDays) * 1000);
    } catch (error) {
      this.#state = { ...this.#state, problem: safeText(error instanceof Error ? error.message : String(error)) };
    }
    return this.#state;
  }

  async #expire(bucket: S3Bucket, before: number): Promise<void> {
    for (const key of (await files(bucket)).slice(0, -1).filter((k) => timeOf(k) < before)) {
      await bucket.delete(key).catch((error: unknown) => {
        // It is still locked. The next run tries again.
        if (!(error instanceof StorageError)) throw error;
      });
    }
  }
}

/** Oldest first. */
const files = async (bucket: S3Bucket): Promise<string[]> =>
  (await bucket.list(`${CONTROLLER_PREFIX}/`)).objects.map((o) => o.key).filter((k) => FILE.test(k)).sort();

/** For a new controller. It needs only the storage and the recovery key. */
export async function readSnapshot(
  storage: Pick<NewStorage, 'endpoint' | 'region' | 'bucket' | 'accessKeyId' | 'secretAccessKey'>,
  recoveryKey: string,
  fetcher: typeof fetch,
): Promise<{ data: Buffer; at: string }> {
  const bucket = new S3Bucket(storage, fetcher);
  const newest = (await files(bucket)).at(-1);
  if (newest === undefined) throw new Error('This bucket has no controller backup');
  const data = await promisify(gunzip)(KeyRing.openSnapshot(await bucket.get(newest), recoveryKey));
  return { data, at: new Date(timeOf(newest)).toISOString() };
}
