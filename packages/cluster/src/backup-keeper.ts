import { setTimeout as sleep } from 'node:timers/promises';
import { Archive, type BaseBackup, type Contents, expired, lockRules, lockSeconds, type Range, restorable } from '@dbpilot/backup';
import { NotFoundError, safeText } from '@dbpilot/core';
import { type BackupSettings, BackupStore, type ClusterRecord, ClusterStore } from '@dbpilot/store';
import { openStorage, protectStorage } from './storage.ts';
import type { ClusterDeps } from './worker.ts';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** PBM writes a file every minute. */
const LATE_AFTER = 5 * MINUTE;
/** After this, the row of oplog files will not continue by itself. */
const STALLED_AFTER = 15 * MINUTE;
const RETRY_AFTER = HOUR;
const FRESH_MS = 10_000;

export interface BackupView {
  /** When dbpilot last read the storage, or null when it never could. Everything below is from then. */
  at: number | null;
  /** Why the newest look failed. */
  error: string | null;
  backups: BaseBackup[];
  ranges: Range[];
  gaps: Range[];
  /** What a person should know, in order of importance. */
  problems: string[];
}
interface Seen {
  triedAt: number;
  archive: Archive;
  version: string;
  at: number | null;
  error: string | null;
  contents: Contents;
}

/** Looks after the backups of every database: what can be restored, what is due, and what can go. */
export class BackupKeeper {
  readonly #deps: ClusterDeps;
  readonly #isHealthy: (clusterId: string) => boolean;
  readonly #startBackup: (cluster: ClusterRecord) => boolean;
  readonly #store: BackupStore;
  readonly #clusters: ClusterStore;
  readonly #seen = new Map<string, Seen>();
  readonly #triedAt = new Map<string, number>();

  constructor(deps: ClusterDeps, isHealthy: (clusterId: string) => boolean, startBackup: (cluster: ClusterRecord) => boolean) {
    this.#deps = deps;
    this.#isHealthy = isHealthy;
    this.#startBackup = startBackup;
    this.#store = new BackupStore(deps.db);
    this.#clusters = new ClusterStore(deps.db);
  }

  get #now(): number {
    return Math.floor(this.#deps.now() / 1000);
  }

  /** Reads the storage now. It also works for a deleted database. */
  async look(clusterId: string): Promise<BackupView> {
    const settings = this.#store.settings(clusterId);
    if (!settings) throw new NotFoundError('This database has no backups');
    const seen = this.#open(settings);
    seen.triedAt = this.#deps.now();
    try {
      seen.contents = await seen.archive.refresh(this.#deps.now());
      seen.at = this.#deps.now();
      seen.error = null;
    } catch (error) {
      seen.error = safeText(error instanceof Error ? error.message : String(error));
    }
    return this.#describe(settings, seen);
  }

  /** For a page: looks at most every some seconds, and shows what is known when the storage is slow. */
  async fresh(clusterId: string, patienceMs = 5_000): Promise<BackupView> {
    const settings = this.#store.settings(clusterId);
    const seen = settings && this.#open(settings);
    if (seen && this.#deps.now() - seen.triedAt < FRESH_MS) return this.#describe(settings, seen);
    const slow = new AbortController();
    const known = sleep(patienceMs, undefined, { signal: slow.signal }).then(() => this.view(clusterId));
    known.catch(() => {});
    try {
      const looked = this.look(clusterId);
      return (await Promise.race([looked, known])) ?? (await looked);
    } finally {
      slow.abort();
    }
  }

  /** What is known without asking the storage. */
  view(clusterId: string): BackupView | null {
    const settings = this.#store.settings(clusterId);
    return settings ? this.#describe(settings, this.#open(settings)) : null;
  }

  #open(settings: BackupSettings): Seen {
    const { ownerId, endpoint, bucket, prefix, secretsSealed } = settings;
    const version = [endpoint, bucket, prefix, secretsSealed.toString('base64')].join();
    const known = this.#seen.get(ownerId);
    if (known?.version === version) return known;
    const seen: Seen = {
      archive: new Archive(openStorage(this.#deps, settings).bucket, prefix), version,
      triedAt: 0, at: null, error: null, contents: { backups: [], chunks: [], leftovers: [] },
    };
    this.#seen.set(ownerId, seen);
    return seen;
  }

  #describe(settings: BackupSettings, { at, error, contents }: Seen): BackupView {
    const { ranges, gaps } = restorable(contents.backups, contents.chunks);
    const problems: string[] = [];
    const isLive = this.#clusters.get(settings.ownerId).status !== 'deleted';
    if (error !== null) problems.push(`dbpilot cannot read the backup storage now: ${error}`);
    if (at !== null && isLive && settings.state === 'ready') {
      const newest = Math.max(ranges.at(-1)?.to ?? 0, lastGood(contents)?.lastWrite.t ?? 0);
      const late = this.#now - newest;
      if (newest === 0) problems.push('There is no complete backup yet.');
      else if (late > LATE_AFTER) problems.push(`Changes of the last ${Math.round(late / MINUTE)} minutes cannot be restored.`);
      const started = lastGood(contents)?.startedAt ?? 0;
      if (newest > 0 && this.#now - started > DAY + 2 * HOUR) problems.push('The daily backup is late.');
    }
    if (!settings.isProtected && settings.state === 'ready') {
      problems.push('These backups can be deleted with the key that is on the database server, because the bucket has no Object Lock.');
    }
    return { at, error, backups: contents.backups, ranges, gaps, problems };
  }

  #live(): { cluster: ClusterRecord; settings: BackupSettings }[] {
    return this.#clusters.list().flatMap((cluster) => {
      const settings = this.#store.settings(cluster.id);
      return cluster.status === 'ready' && settings?.state === 'ready' ? [{ cluster, settings }] : [];
    });
  }

  async lookAll(): Promise<void> {
    await Promise.all(this.#live().map(({ cluster }) => this.look(cluster.id)));
  }

  /** Starts the daily backup, or an earlier one when the row of oplog files is broken. */
  planDue(): void {
    for (const { cluster, settings } of this.#live()) {
      const seen = this.#open(settings);
      // Without a fresh look at both, nobody knows what is missing. An unreachable server would
      // leave an operation that waits and blocks every other one.
      if (seen.error !== null || seen.at === null || !this.#isHealthy(cluster.id)) continue;
      if (this.#now - (this.#triedAt.get(cluster.id) ?? 0) < RETRY_AFTER) continue;
      if (!isDue(seen.contents, settings.startMinute, this.#now)) continue;
      if (this.#startBackup(cluster)) this.#triedAt.set(cluster.id, this.#now);
    }
  }

  /** Deletes what the retention does not need any more. Backups of deleted databases all stay. */
  async expireAll(): Promise<void> {
    for (const { cluster, settings } of this.#live()) {
      try {
        await this.#expire(settings);
      } catch (error) {
        this.#deps.log(`The old backups of ${cluster.name} could not be deleted`, error);
      }
    }
  }

  async #expire(settings: BackupSettings): Promise<void> {
    const { ownerId, retentionDays, isProtected } = settings;
    const wasApplied = await this.#hasLocks(settings);
    const isNowProtected = await protectStorage(this.#deps, settings);
    if (!wasApplied) this.#deps.log(`Somebody changed the locks of the bucket ${settings.bucket}. dbpilot set them again`);
    if (isNowProtected !== isProtected) this.#store.setProtected(ownerId, isNowProtected);

    // A restore may read the oldest files at this moment.
    const restoring = this.#store.restores(ownerId).some((r) => r.finishedAt === null && this.#deps.now() - r.startedAt < DAY * 1000);
    const view = await this.look(ownerId);
    const seen = this.#open(settings);
    if (restoring || view.error !== null) return;
    const { backups, chunks, leftovers } = seen.contents;
    const keep = new Set(this.#store.kept(ownerId));
    const old = expired({ backups, chunks, keep, now: this.#now, retentionDays });
    const broken = leftovers.filter((name) => !keep.has(name) && Date.parse(name) / 1000 <= this.#now - lockSeconds(retentionDays));
    const locked = await seen.archive.remove({ backups: [...old.backups, ...broken], chunks: old.chunks });
    if (locked > 0) this.#deps.log(`${locked} old backup files in ${settings.bucket} are still locked`);
    this.#store.forgetBackups(ownerId, old.backups);
  }

  async #hasLocks(settings: BackupSettings): Promise<boolean> {
    const { locks } = openStorage(this.#deps, settings);
    return locks === null || (await locks.isApplied(lockRules(settings.prefix, settings.retentionDays, this.#store.kept(settings.ownerId))));
  }
}

const lastGood = ({ backups }: Contents): BaseBackup | undefined =>
  backups.filter((b) => b.status === 'done').sort((a, b) => b.startedAt - a.startedAt)[0];

function isDue(contents: Contents, startMinute: number, now: number): boolean {
  const good = lastGood(contents);
  if (!good) return true;
  const today = Math.floor(now / DAY) * DAY + startMinute * MINUTE;
  if (good.startedAt < (today <= now ? today : today - DAY)) return true;
  const newestFile = Math.max(0, ...contents.chunks.slice(-1).map((c) => c.end.t));
  const restorableUntil = restorable(contents.backups, contents.chunks).ranges.at(-1)?.to ?? 0;
  const afterGap = newestFile > Math.max(restorableUntil, good.lastWrite.t);
  return afterGap || now - Math.max(newestFile, good.lastWrite.t) > STALLED_AFTER;
}
