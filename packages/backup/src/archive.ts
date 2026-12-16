import { type S3Bucket, StorageError } from './s3.ts';
import type { BaseBackup, Chunk, Timestamp } from './window.ts';

const HOUR_MS = 3_600_000;
const META = '.pbm.json';
const OPLOG = 'pbmPitr/';
/** Deleting one day of oplog is about 1440 requests. */
const PARALLEL = 10;
export const BACKUP_NAME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const CHUNK_NAME = /^(\d{14})-(\d+)\.(\d{14})-(\d+)\.oplog(\.\w+)?$/;

export interface Contents {
  backups: BaseBackup[];
  chunks: Chunk[];
  /** Folders of backups without a description: still running, or left over from an interrupted removal. */
  leftovers: string[];
}

/** What PBM stored for one database, read from its file names and descriptions. */
export class Archive {
  readonly #bucket: S3Bucket;
  readonly #prefix: string;
  readonly #backups = new Map<string, BaseBackup>();
  #chunks = new Map<string, Chunk>();
  #listedAt: number | undefined;
  #looking: Promise<Contents> | undefined;

  constructor(bucket: S3Bucket, prefix: string) {
    this.#bucket = bucket;
    this.#prefix = prefix;
  }

  /** Looks again. On an error, what was known before stays. */
  refresh(now: number = Date.now()): Promise<Contents> {
    return (this.#looking ??= this.#look(now).finally(() => { this.#looking = undefined; }));
  }

  async #look(now: number): Promise<Contents> {
    // New files sort after old ones. Once an hour everything is read, because files also disappear.
    const complete = this.#listedAt === undefined || now - this.#listedAt >= HOUR_MS;
    const after = complete ? undefined : [...this.#chunks.keys()].at(-1);
    const oplog = await this.#bucket.list(`${this.#prefix}/${OPLOG}`, after === undefined ? {} : { after });
    const { objects, folders } = await this.#bucket.list(`${this.#prefix}/`, { delimiter: '/' });

    const names = objects.map((o) => o.key.slice(this.#prefix.length + 1)).filter((k) => k.endsWith(META))
      .map((k) => k.slice(0, -META.length)).filter((n) => BACKUP_NAME.test(n));
    const read = new Map<string, BaseBackup>();
    for (const name of names) {
      read.set(name, this.#backups.get(name) ?? describe(name, await this.#bucket.get(`${this.#prefix}/${name}${META}`)));
    }

    const found = oplog.objects.map(({ key }) => chunkOf(key)).filter((c) => c !== undefined);
    this.#chunks = new Map([...(complete ? [] : this.#chunks), ...found.map((c) => [c.key, c] as const)]);
    if (complete) this.#listedAt = now;
    this.#backups.clear();
    for (const [name, backup] of read) this.#backups.set(name, backup);
    return {
      backups: [...read.values()],
      chunks: [...this.#chunks.values()],
      leftovers: folders.map((f) => f.slice(this.#prefix.length + 1, -1)).filter((f) => BACKUP_NAME.test(f) && !read.has(f)),
    };
  }

  /** Returns how many files are still locked. They are found again at the next time. */
  async remove({ backups, chunks }: { backups: readonly string[]; chunks: readonly string[] }): Promise<number> {
    let locked = 0;
    const remove = async (key: string): Promise<boolean> => {
      try {
        await this.#bucket.delete(key);
        return true;
      } catch (error) {
        if (!(error instanceof StorageError)) throw error;
        locked++;
        return false;
      }
    };
    for (const name of backups) {
      // Without its description, nobody can choose the backup any more.
      if (!(await remove(`${this.#prefix}/${name}${META}`))) continue;
      this.#backups.delete(name);
      const { objects } = await this.#bucket.list(`${this.#prefix}/${name}/`);
      await inParallel(objects.map((o) => o.key), remove);
    }
    await inParallel(chunks, async (key) => {
      if (await remove(key)) this.#chunks.delete(key);
    });
    return locked;
  }
}

async function inParallel(items: readonly string[], work: (item: string) => Promise<unknown>): Promise<void> {
  const left = [...items];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
  }));
}

const seconds = (digits: string): number =>
  Date.parse(digits.replace(/(....)(..)(..)(..)(..)(..)/, '$1-$2-$3T$4:$5:$6Z')) / 1000;

function chunkOf(key: string): Chunk | undefined {
  const [, start = '', i, end = '', j] = CHUNK_NAME.exec(key.split('/').at(-1) ?? '') ?? [];
  const chunk = { key, start: { t: seconds(start), i: Number(i) }, end: { t: seconds(end), i: Number(j) } };
  return Number.isFinite(chunk.start.t) && Number.isFinite(chunk.end.t) ? chunk : undefined;
}

/** A database server wrote this file, so nothing in it is believed without a check. */
function describe(name: string, file: Buffer): BaseBackup {
  const broken: BaseBackup = {
    name, status: 'broken', startedAt: Date.parse(name) / 1000, lastWrite: { t: 0, i: 0 }, size: 0, uncompressed: 0, mongodb: '', replicaSet: '',
  };
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(file.toString()) as Record<string, unknown>;
  } catch {
    return broken;
  }
  const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : NaN);
  const last = meta?.['last_write_ts'] as { T?: unknown; I?: unknown } | undefined;
  const sets = meta?.['replsets'] as { name?: unknown }[] | undefined;
  const replicaSet = Array.isArray(sets) && sets.length === 1 ? sets[0]?.name : undefined;
  const lastWrite: Timestamp = { t: count(last?.T), i: count(last?.I) };
  const mongodb = meta?.['mongodb_version'];
  if (meta?.['status'] === 'error' || meta?.['status'] === 'canceled') return { ...broken, status: 'error' };
  if (
    meta?.['name'] !== name || meta['status'] !== 'done' || meta['type'] !== 'physical' || !(lastWrite.t > 0) || !(lastWrite.i >= 0) ||
    typeof replicaSet !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(replicaSet) ||
    typeof mongodb !== 'string' || !/^[\d.-]{1,20}$/.test(mongodb)
  ) return broken;
  return {
    ...broken, status: 'done', lastWrite, replicaSet, mongodb,
    size: count(meta['size']) || 0, uncompressed: count(meta['size_uncompressed']) || 0,
  };
}
