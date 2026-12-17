import type { Maintenance } from '@dbpilot/store';
import type { Availability } from './members.ts';

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const MAX_LAG_SECONDS = 10;
const BACKUP_AGE = 26 * HOUR;

/** When the window that contains `now` began, or null outside of it. */
export function windowStart({ weekday, hour }: Maintenance, now: number): number | null {
  const day = new Date(now);
  const sameWeek = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - day.getUTCDay() + weekday, hour);
  for (const start of [sameWeek, sameWeek - WEEK]) if (now >= start && now < start + HOUR) return start;
  return null;
}

export interface Situation {
  maintenance: Maintenance;
  now: number;
  version: string;
  /** The newest tested patch, or null. */
  available: string | null;
  busy: boolean;
  servers: number;
  level: Availability['level'];
  /** The largest delay of a secondary. Null when one is unknown. */
  maxLagSeconds: number | null;
  backupsOn: boolean;
  lastBackupAt: number | null;
}
export type Decision =
  /** Nothing now. Look again in a minute. */
  | { kind: 'wait' }
  /** Nothing in this window, and nothing to tell. */
  | { kind: 'done' }
  | { kind: 'update'; version: string }
  /** Nothing in this window. A person should know why. */
  | { kind: 'skip'; reason: string };

/** Section 5.6 of dbpilot.md: only a healthy database with a recent backup, otherwise skip and alert. */
export function decide(s: Situation): Decision {
  const start = windowStart(s.maintenance, s.now);
  if (!s.maintenance.auto || start === null || (s.maintenance.lastRunAt ?? 0) >= start) return { kind: 'wait' };
  if (s.available === null || (s.maintenance.notBefore ?? 0) > s.now) return { kind: 'done' };
  if (s.level === 'unknown') return { kind: 'wait' };
  const skip = (reason: string): Decision => ({ kind: 'skip', reason: `The update to ${s.available} was skipped: ${reason}.` });
  if (s.busy) return skip('another change is not finished');
  if (s.servers < 3 && !s.maintenance.allowDowntime) {
    return skip('with fewer than three servers, it stops the database for some seconds. An owner can allow this, or start it by hand');
  }
  if (s.maxLagSeconds !== null && s.maxLagSeconds > MAX_LAG_SECONDS) return skip(`a server is ${s.maxLagSeconds} seconds behind`);
  if (s.level !== 'high' && !(s.servers < 3 && (s.level === 'single' || s.level === 'copy'))) return skip('not all servers are healthy');
  if (s.maxLagSeconds === null) return skip('the delay of a server is unknown');
  if (s.backupsOn && (s.lastBackupAt === null || s.now - s.lastBackupAt > BACKUP_AGE)) return skip('there is no backup in the last 26 hours');
  return { kind: 'update', version: s.available };
}
