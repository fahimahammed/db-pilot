import type { Maintenance } from '@dbpilot/store';
import { describe, expect, test } from 'vitest';
import { decide, windowStart } from '../maintenance.ts';

const HOUR = 3_600_000;
// Tuesday, 2026-12-15, 03:00 UTC.
const TUESDAY_3 = Date.UTC(2026, 11, 15, 3);
const window: Maintenance = { clusterId: 'c', weekday: 2, hour: 3, auto: true, allowDowntime: false, notBefore: null, lastRunAt: null };

test('the window is one hour a week, in UTC', () => {
  expect(windowStart(window, TUESDAY_3)).toBe(TUESDAY_3);
  expect(windowStart(window, TUESDAY_3 + 59 * 60_000)).toBe(TUESDAY_3);
  expect(windowStart(window, TUESDAY_3 + HOUR)).toBeNull();
  expect(windowStart(window, TUESDAY_3 - 1)).toBeNull();
  expect(windowStart(window, TUESDAY_3 + 7 * 24 * HOUR + 5)).toBe(TUESDAY_3 + 7 * 24 * HOUR);
});

describe('decide', () => {
  const healthy = {
    maintenance: window, now: TUESDAY_3 + 60_000, version: '8.0.40-17', available: '8.0.41-18', busy: false,
    servers: 3, level: 'high' as const, maxLagSeconds: 0, backupsOn: true, lastBackupAt: TUESDAY_3 - 3 * HOUR,
  };
  test('updates a healthy database once in its window', () => {
    expect(decide(healthy)).toEqual({ kind: 'update', version: '8.0.41-18' });
    expect(decide({ ...healthy, maintenance: { ...window, lastRunAt: TUESDAY_3 } })).toEqual({ kind: 'wait' });
    expect(decide({ ...healthy, now: TUESDAY_3 + 2 * HOUR })).toEqual({ kind: 'wait' });
    expect(decide({ ...healthy, maintenance: { ...window, auto: false } })).toEqual({ kind: 'wait' });
  });
  test('nothing to do is not a problem', () => {
    expect(decide({ ...healthy, available: null })).toEqual({ kind: 'done' });
    expect(decide({ ...healthy, maintenance: { ...window, notBefore: TUESDAY_3 + 24 * HOUR } })).toEqual({ kind: 'done' });
  });
  test.each([
    [{ level: 'reduced' as const }, 'not all servers are healthy'],
    [{ maxLagSeconds: 30 }, '30 seconds behind'],
    [{ maxLagSeconds: null }, 'delay of a server is unknown'],
    [{ lastBackupAt: TUESDAY_3 - 27 * HOUR }, 'no backup in the last 26 hours'],
    [{ lastBackupAt: null }, 'no backup in the last 26 hours'],
    [{ busy: true }, 'another change is not finished'],
    [{ servers: 1, level: 'single' as const }, 'stops the database for some seconds'],
    [{ servers: 2, level: 'copy' as const }, 'stops the database for some seconds'],
  ])('skips and says why: %o', (change, reason) => {
    expect(decide({ ...healthy, ...change })).toEqual({ kind: 'skip', reason: expect.stringContaining(reason) });
  });
  test('one server, when an owner allowed the downtime; no backups, when there are none', () => {
    const single = { ...healthy, servers: 1, level: 'single' as const, maintenance: { ...window, allowDowntime: true } };
    expect(decide(single)).toEqual({ kind: 'update', version: '8.0.41-18' });
    expect(decide({ ...healthy, backupsOn: false, lastBackupAt: null })).toEqual({ kind: 'update', version: '8.0.41-18' });
  });
  test('waits for the first measurement', () => {
    expect(decide({ ...healthy, level: 'unknown' })).toEqual({ kind: 'wait' });
  });
});
