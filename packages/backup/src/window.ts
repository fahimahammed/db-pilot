const DAY = 86_400;

/** MongoDB's cluster time: seconds, and a number for several writes in one second. */
export interface Timestamp {
  t: number;
  i: number;
}
export interface BaseBackup {
  /** PBM's name: the time when it started, such as 2026-12-16T02:00:00Z. */
  name: string;
  status: 'done' | 'error' | 'broken';
  startedAt: number;
  lastWrite: Timestamp;
  size: number;
  uncompressed: number;
  mongodb: string;
  replicaSet: string;
}
/** One file with about a minute of the oplog. */
export interface Chunk {
  key: string;
  start: Timestamp;
  end: Timestamp;
}
/** Both ends are seconds that can be restored. */
export interface Range {
  from: number;
  to: number;
}
export interface Window {
  ranges: Range[];
  gaps: Range[];
}

export const compareTime = (a: Timestamp, b: Timestamp): number => a.t - b.t || a.i - b.i;

/**
 * Every second that PBM can restore. It needs a base backup, and from its last write an unbroken
 * row of oplog files. PBM checks the row with the same rule before it restores.
 */
export function restorable(backups: readonly BaseBackup[], chunks: readonly Chunk[]): Window {
  const good = backups.filter((b) => b.status === 'done').sort((a, b) => compareTime(a.lastWrite, b.lastWrite));
  const rows: { start: Timestamp; last: Timestamp; end: Timestamp }[] = [];
  for (const chunk of [...chunks].sort((a, b) => compareTime(a.start, b.start))) {
    const row = rows.at(-1);
    if (row && compareTime(chunk.start, row.last) <= 0) {
      row.last = chunk.end;
      if (compareTime(chunk.end, row.end) > 0) row.end = chunk.end;
    } else rows.push({ start: chunk.start, last: chunk.end, end: chunk.end });
  }
  const ranges: Range[] = [];
  for (const { start, end } of rows) {
    const base = good.find((b) => compareTime(b.lastWrite, start) >= 0 && compareTime(b.lastWrite, end) <= 0);
    // A restore time has no number inside its second, so the second of the backup itself is too early.
    if (base && base.lastWrite.t + 1 <= end.t) ranges.push({ from: base.lastWrite.t + 1, to: end.t });
  }
  const gaps = ranges.slice(1).map((range, i) => ({ from: ranges[i]?.to ?? 0, to: range.from }));
  return { ranges, gaps };
}

/** Objects stay locked one day longer, because the window starts from a backup that is up to a day older. */
export const lockSeconds = (retentionDays: number): number => (retentionDays + 1) * DAY;

/** What is not needed any more for the last `retentionDays`. */
export function expired({ backups, chunks, keep, now, retentionDays }: {
  backups: readonly BaseBackup[]; chunks: readonly Chunk[]; keep: ReadonlySet<string>; now: number; retentionDays: number;
}): { backups: string[]; chunks: string[] } {
  const windowStart = now - retentionDays * DAY;
  const unlocked = now - lockSeconds(retentionDays);
  const oldestNeeded = backups
    .filter((b) => b.status === 'done' && b.lastWrite.t <= windowStart)
    .sort((a, b) => compareTime(b.lastWrite, a.lastWrite))[0];
  const before = (time: Timestamp) => oldestNeeded !== undefined && compareTime(time, oldestNeeded.lastWrite) < 0 && time.t <= unlocked;
  return {
    backups: backups
      .filter((b) => !keep.has(b.name) && (b.status === 'done' ? before(b.lastWrite) : b.startedAt <= unlocked))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((b) => b.name),
    chunks: chunks.filter((c) => before(c.end)).map((c) => c.key),
  };
}
