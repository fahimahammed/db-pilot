import { beforeEach, expect, test } from 'vitest';
import { Archive } from '../archive.ts';
import { R2Locks, lockRules, proveLock, r2Account } from '../locks.ts';
import { S3Bucket } from '../s3.ts';
import { FakeBucket, writeBackup, writeOplog } from '../testing.ts';

const ACCOUNT = 'a'.repeat(32);
let storage: FakeBucket;
let bucket: S3Bucket;
let archive: Archive;
beforeEach(() => {
  storage = new FakeBucket();
  bucket = new S3Bucket({ endpoint: 'https://s3.test', region: 'auto', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' }, storage.fetch);
  archive = new Archive(bucket, 'shop-1');
});
const at = (iso: string) => Date.parse(iso) / 1000;

test('reads what PBM wrote', async () => {
  const name = writeBackup(storage, 'shop-1', 'shop', at('2026-12-16T02:00:00Z'));
  writeOplog(storage, 'shop-1', 'shop', at('2026-12-16T01:59:00Z'), at('2026-12-16T02:05:00Z'));
  storage.objects.set('shop-1/.pbm.init', Buffer.from('2.17.1'));
  storage.objects.set('shop-1/.pbm.restore/x/cluster.hb', Buffer.from('1'));
  const { backups, chunks } = await archive.refresh();
  expect(backups).toMatchObject([{ name, status: 'done', replicaSet: 'shop', mongodb: '8.0.40-17', lastWrite: { t: at('2026-12-16T02:00:00Z') } }]);
  expect(chunks).toHaveLength(6);
  expect(chunks[0]).toMatchObject({ start: { t: at('2026-12-16T01:59:00Z'), i: 1 }, end: { t: at('2026-12-16T02:00:00Z'), i: 1 } });
});

test('asks only for what is new, and for everything after an hour', async () => {
  writeBackup(storage, 'shop-1', 'shop', 1_800_000_000);
  writeOplog(storage, 'shop-1', 'shop', 1_800_000_000, 1_800_000_600);
  await archive.refresh(0);
  storage.requests = [];
  writeOplog(storage, 'shop-1', 'shop', 1_800_000_600, 1_800_000_660);
  expect((await archive.refresh(60_000)).chunks).toHaveLength(11);
  expect(storage.requests).toHaveLength(2);
  expect(storage.requests.join()).toContain('start-after');
  const [first = ''] = [...storage.objects.keys()].filter((k) => k.includes('pbmPitr'));
  storage.objects.delete(first);
  expect((await archive.refresh(120_000)).chunks).toHaveLength(11);
  expect((await archive.refresh(3_700_000)).chunks).toHaveLength(10);
});

test('a failed look changes nothing that was known', async () => {
  writeBackup(storage, 'shop-1', 'shop', 1_800_000_000);
  await archive.refresh();
  storage.down = true;
  await expect(archive.refresh()).rejects.toThrow('does not answer');
  storage.down = false;
  expect((await archive.refresh()).backups).toHaveLength(1);
});

test('a description that cannot be read is a broken backup, not an error for all', async () => {
  writeBackup(storage, 'shop-1', 'shop', 1_800_000_000);
  storage.objects.set('shop-1/2026-01-01T00:00:00Z.pbm.json', Buffer.from('{"name":"../../x","status":"done"}'));
  storage.objects.set('shop-1/2026-01-02T00:00:00Z.pbm.json', Buffer.from('not json'));
  expect((await archive.refresh()).backups.map((b) => b.status)).toEqual(['broken', 'broken', 'done']);
});

test('removing takes the description first, so that half a backup is never offered', async () => {
  const name = writeBackup(storage, 'shop-1', 'shop', 1_800_000_000);
  await archive.refresh();
  storage.requests = [];
  expect(await archive.remove({ backups: [name], chunks: [] })).toBe(0);
  expect(storage.requests[0]).toContain('.pbm.json');
  expect([...storage.objects.keys()]).toEqual([]);
});

test('a locked file is left for later', async () => {
  const name = writeBackup(storage, 'shop-1', 'shop', 1_800_000_000);
  storage.rules = [{ id: 'x', enabled: true, prefix: 'shop-1/2', condition: { type: 'Indefinite' } }];
  await archive.refresh();
  expect(await archive.remove({ backups: [name], chunks: [] })).toBe(1);
  expect(storage.objects.size).toBe(2);
});

test('files that an interrupted removal left behind are found', async () => {
  storage.objects.set('shop-1/2026-01-01T00:00:00Z/shop/WiredTiger.s2', Buffer.from('x'));
  const { leftovers } = await archive.refresh();
  expect(leftovers).toEqual(['2026-01-01T00:00:00Z']);
});

test('lock rules cover backups and oplog, and leave free what PBM rewrites', async () => {
  const locks = new R2Locks({ endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, bucket: 'b', token: 't' }, storage.fetch);
  storage.rules = [{ id: 'mine', enabled: true, prefix: 'photos/', condition: { type: 'Indefinite' } }];
  await locks.apply(lockRules('shop-1', 7, ['2026-12-01T02:00:00Z']));
  expect(storage.rules.map((r) => [r.prefix, r.condition])).toEqual([
    ['photos/', { type: 'Indefinite' }],
    ['shop-1/2', { type: 'Age', maxAgeSeconds: 8 * 86_400 }],
    ['shop-1/pbmPitr/', { type: 'Age', maxAgeSeconds: 8 * 86_400 }],
    ['shop-1/2026-12-01T02:00:00Z', { type: 'Indefinite' }],
  ]);
  for (const free of ['shop-1/.pbm.init', 'shop-1/.pbm.restore/r/cluster.hb']) {
    await bucket.put(free, '1');
    await bucket.put(free, '2');
    await bucket.delete(free);
  }
  await locks.apply(lockRules('shop-1', 7, []));
  expect(storage.rules).toHaveLength(3);
  await proveLock(bucket, 'shop-1/2', async () => {});
  await proveLock(bucket, 'shop-1/2', async () => {});
});

test('a lock that does not hold is reported', async () => {
  storage.ignoresLocks = true;
  await expect(proveLock(bucket, 'shop-1/2', async () => {})).rejects.toThrow('still deletes');
});

test('a refused token is an error without the token', async () => {
  const locks = new R2Locks({ endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, bucket: 'b', token: 'secret-token' },
    (async () => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 })) as typeof fetch);
  await expect(locks.apply([])).rejects.toThrow(/Authentication error.*Workers R2 Storage/);
});

test.each([
  [`https://${ACCOUNT}.r2.cloudflarestorage.com`, { account: ACCOUNT, jurisdiction: null }],
  [`https://${ACCOUNT}.eu.r2.cloudflarestorage.com`, { account: ACCOUNT, jurisdiction: 'eu' }],
  ['https://s3.amazonaws.com', undefined], [`https://${ACCOUNT}.r2.cloudflarestorage.com.evil.test`, undefined],
])('%s', (endpoint, wanted) => expect(r2Account(endpoint)).toEqual(wanted));
