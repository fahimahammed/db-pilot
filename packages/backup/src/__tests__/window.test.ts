import { describe, expect, test } from 'vitest';
import { type BaseBackup, type Chunk, expired, restorable } from '../window.ts';

const DAY = 86_400;
const base = (at: number, more: Partial<BaseBackup> = {}): BaseBackup => ({
  name: `b${at}`, status: 'done', startedAt: at - 60, lastWrite: { t: at, i: 5 }, size: 1, uncompressed: 2, mongodb: '8.0.40-17', replicaSet: 'shop', ...more,
});
const chunk = (from: number, to: number, i = 1): Chunk => ({ key: `c${from}`, start: { t: from, i }, end: { t: to, i } });

describe('restorable', () => {
  test('starts after the base backup and ends with the oplog', () =>
    expect(restorable([base(100)], [chunk(90, 150), chunk(150, 210)])).toEqual({ ranges: [{ from: 101, to: 210 }], gaps: [] }));

  test('oplog without a base backup restores nothing', () => {
    expect(restorable([], [chunk(90, 150)]).ranges).toEqual([]);
    expect(restorable([base(80)], [chunk(90, 150)]).ranges).toEqual([]);
    expect(restorable([base(100, { status: 'error' })], [chunk(90, 150)]).ranges).toEqual([]);
  });

  test('a backup without oplog after it has no range', () => {
    expect(restorable([base(100)], []).ranges).toEqual([]);
    expect(restorable([base(100)], [chunk(50, 100, 9)]).ranges).toEqual([]);
  });

  test('a missing file makes a gap until the next base backup, not until the next file', () =>
    expect(restorable([base(100), base(400)], [chunk(90, 200), chunk(300, 360), chunk(360, 500)])).toEqual({
      ranges: [{ from: 101, to: 200 }, { from: 401, to: 500 }], gaps: [{ from: 200, to: 401 }],
    }));

  test('a hole inside one second is a gap too', () =>
    expect(restorable([base(100), base(170)], [chunk(90, 150, 1), chunk(150, 210, 2)]).gaps).toEqual([{ from: 150, to: 171 }]));

  test('files may overlap and arrive in any order', () =>
    expect(restorable([base(100)], [chunk(140, 210), chunk(90, 150)]).ranges).toEqual([{ from: 101, to: 210 }]));

  test('a file inside another one breaks the row, because PBM refuses it', () =>
    expect(restorable([base(100)], [chunk(90, 150), chunk(95, 120), chunk(140, 210)]).ranges).toEqual([{ from: 101, to: 150 }]));
});

describe('expired', () => {
  const now = 100 * DAY;
  const day = (n: number) => now - n * DAY;
  const find = (backups: BaseBackup[], chunks: Chunk[] = [], keep: string[] = [], days = 7) => {
    const found = expired({ backups, chunks, keep: new Set(keep), now, retentionDays: days });
    return { backups: found.backups, chunks: found.chunks };
  };

  test('keeps the newest backup before the window, because the window starts from it', () => {
    const backups = [6.5, 7.5, 8.5, 9.5].map((n) => base(day(n)));
    expect(find(backups).backups).toEqual([`b${day(9.5)}`, `b${day(8.5)}`]);
  });

  test('never deletes the only backup, however old', () =>
    expect(find([base(day(60))], [chunk(day(61), day(60.5)), chunk(day(60.5), day(59))])).toEqual({ backups: [], chunks: [`c${day(61)}`] }));

  test('a failed backup does not replace a good one', () =>
    expect(find([base(day(30)), base(day(7.5), { status: 'error' })]).backups).toEqual([]));

  test('old failed backups go, young ones are still locked', () =>
    expect(find([base(day(30), { status: 'error' }), base(day(3), { status: 'error' }), base(day(1))]).backups).toEqual([`b${day(30)}`]));

  test('a kept backup stays, and its oplog does not', () =>
    expect(find([base(day(30)), base(day(8))], [chunk(day(31), day(29)), chunk(day(9), day(7))], [`b${day(30)}`]))
      .toEqual({ backups: [], chunks: [`c${day(31)}`] }));

  test('waits until the lock of one more day has ended', () =>
    expect(find([base(day(7.8)), base(day(7.1))]).backups).toEqual([]));
});
