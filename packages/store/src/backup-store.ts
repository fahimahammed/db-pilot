import { ConflictError } from '@dbpilot/core';
import type { Database } from './database.ts';

/** Owner of the storage for backups of the controller itself. */
export const CONTROLLER = 'controller';

export interface BackupSettings {
  /** A cluster, or CONTROLLER. */
  ownerId: string;
  kind: 'r2' | 's3';
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretsSealed: Buffer;
  retentionDays: number;
  /** Minutes after 00:00 UTC. */
  startMinute: number;
  /** `saving` until an operation has put the settings into use. */
  state: 'saving' | 'ready';
  /** The storage refused to delete a locked file. */
  isProtected: boolean;
}
export interface BackupNote {
  clusterId: string;
  name: string;
  label: string;
  /** Not deleted when the retention ends. */
  keep: boolean;
  requestedBy: string;
}
export interface RestoreRecord {
  /** Of the operation. */
  id: string;
  sourceId: string;
  targetId: string;
  /** A time in UTC, or the name of a backup. */
  wanted: string;
  isDrill: boolean;
  startedAt: number;
  /** Only set when the data was checked. */
  finishedAt: number | null;
  report: Record<string, unknown> | null;
}

const SETTINGS = `SELECT owner_id AS ownerId, kind, endpoint, region, bucket, prefix, access_key_id AS accessKeyId,
  secrets_sealed AS secretsSealed, retention_days AS retentionDays, start_minute AS startMinute, state,
  protected AS isProtected FROM backup_settings`;
const RESTORE = `SELECT id, source_id AS sourceId, target_id AS targetId, wanted, drill AS isDrill,
  started_at AS startedAt, finished_at AS finishedAt, report FROM restores`;

type SettingsRow = Omit<BackupSettings, 'isProtected'> & { isProtected: number };
type RestoreRow = Omit<RestoreRecord, 'isDrill' | 'report'> & { isDrill: number; report: string | null };
const toSettings = (row: SettingsRow): BackupSettings => ({ ...row, isProtected: row.isProtected === 1 });

export class BackupStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  settings(ownerId: string): BackupSettings | undefined {
    const row = this.#db.prepare(`${SETTINGS} WHERE owner_id = ?`).get(ownerId) as SettingsRow | undefined;
    return row && toSettings(row);
  }

  allSettings(): BackupSettings[] {
    return (this.#db.prepare(`${SETTINGS} ORDER BY rowid`).all() as SettingsRow[]).map(toSettings);
  }

  saveSettings(s: Omit<BackupSettings, 'state' | 'isProtected'>): void {
    const other = (condition: string) =>
      this.#db.prepare(`SELECT 1 FROM backup_settings WHERE ${condition} AND owner_id <> @ownerId`).get(s) !== undefined;
    if (other('endpoint = @endpoint AND bucket = @bucket')) {
      throw new ConflictError('Something else already uses this bucket. Each database needs its own bucket');
    }
    if (other('access_key_id = @accessKeyId')) {
      throw new ConflictError('Something else already uses this access key. Each database needs its own key');
    }
    this.#db
      .prepare(
        `INSERT INTO backup_settings (owner_id, kind, endpoint, region, bucket, prefix, access_key_id, secrets_sealed, retention_days, start_minute, state)
         VALUES (@ownerId, @kind, @endpoint, @region, @bucket, @prefix, @accessKeyId, @secretsSealed, @retentionDays, @startMinute, 'saving')
         ON CONFLICT (owner_id) DO UPDATE SET kind = excluded.kind, endpoint = excluded.endpoint, region = excluded.region,
           bucket = excluded.bucket, prefix = excluded.prefix, access_key_id = excluded.access_key_id,
           secrets_sealed = excluded.secrets_sealed, retention_days = excluded.retention_days,
           start_minute = excluded.start_minute, state = 'saving', protected = 0`,
      )
      .run(s);
  }

  setState(ownerId: string, state: BackupSettings['state']): void {
    this.#db.prepare('UPDATE backup_settings SET state = ? WHERE owner_id = ?').run(state, ownerId);
  }

  setProtected(ownerId: string, isProtected: boolean): void {
    this.#db.prepare('UPDATE backup_settings SET protected = ? WHERE owner_id = ?').run(isProtected ? 1 : 0, ownerId);
  }

  setSchedule(ownerId: string, s: Pick<BackupSettings, 'retentionDays' | 'startMinute'>): void {
    this.#db
      .prepare('UPDATE backup_settings SET retention_days = @retentionDays, start_minute = @startMinute WHERE owner_id = @ownerId')
      .run({ retentionDays: s.retentionDays, startMinute: s.startMinute, ownerId });
  }

  backups(clusterId: string): BackupNote[] {
    const rows = this.#db
      .prepare('SELECT cluster_id AS clusterId, name, label, keep, requested_by AS requestedBy FROM backups WHERE cluster_id = ? ORDER BY name')
      .all(clusterId) as (Omit<BackupNote, 'keep'> & { keep: number })[];
    return rows.map((row) => ({ ...row, keep: row.keep === 1 }));
  }

  kept(clusterId: string): string[] {
    return this.backups(clusterId).filter((b) => b.keep).map((b) => b.name);
  }

  saveBackup(b: BackupNote): void {
    this.#db
      .prepare(
        `INSERT INTO backups (cluster_id, name, label, keep, requested_by) VALUES (@clusterId, @name, @label, @keep, @requestedBy)
         ON CONFLICT (cluster_id, name) DO UPDATE SET label = excluded.label, keep = excluded.keep, requested_by = excluded.requested_by`,
      )
      .run({ ...b, keep: b.keep ? 1 : 0 });
  }

  setKeep(clusterId: string, name: string, keep: boolean): void {
    this.#db
      .prepare(
        `INSERT INTO backups (cluster_id, name, label, keep, requested_by) VALUES (@clusterId, @name, '', @keep, '')
         ON CONFLICT (cluster_id, name) DO UPDATE SET keep = excluded.keep`,
      )
      .run({ clusterId, name, keep: keep ? 1 : 0 });
  }

  forgetBackups(clusterId: string, names: readonly string[]): void {
    const forget = this.#db.prepare('DELETE FROM backups WHERE cluster_id = ? AND name = ?');
    this.#db.transaction(() => names.forEach((name) => forget.run(clusterId, name)))();
  }

  startRestore(r: Omit<RestoreRecord, 'finishedAt' | 'report'>): void {
    this.#db
      .prepare(
        `INSERT INTO restores (id, source_id, target_id, wanted, drill, started_at)
         VALUES (@id, @sourceId, @targetId, @wanted, @isDrill, @startedAt)`,
      )
      .run({ ...r, isDrill: r.isDrill ? 1 : 0 });
  }

  finishRestore(id: string, finishedAt: number, report: Record<string, unknown>): void {
    this.#db.prepare('UPDATE restores SET finished_at = ?, report = ? WHERE id = ?').run(finishedAt, JSON.stringify(report), id);
  }

  /** The newest first. */
  restores(sourceId: string): RestoreRecord[] {
    const rows = this.#db.prepare(`${RESTORE} WHERE source_id = ? ORDER BY started_at DESC`).all(sourceId) as RestoreRow[];
    return rows.map((row) => ({
      ...row, isDrill: row.isDrill === 1, report: row.report === null ? null : (JSON.parse(row.report) as Record<string, unknown>),
    }));
  }

  /** When a restore last ended with checked data. */
  lastProof(sourceId: string): number | null {
    return this.#db.prepare('SELECT max(finished_at) FROM restores WHERE source_id = ?').pluck().get(sourceId) as number | null;
  }
}
