import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { AlertStore, type Seen } from '../alert-store.ts';
import { type Database, openDatabase } from '../database.ts';

let dir: string;
let db: Database;
let store: AlertStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-alerts-'));
  db = openDatabase(join(dir, 'state'));
  store = new AlertStore(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});

const HOUR = 3_600_000;
const away: Seen = { key: 'c1:n1:away', clusterId: 'c1', kind: 'problem', text: 'n1 of shop does not answer' };
const primary: Seen = { key: 'c1:primary:7', clusterId: 'c1', kind: 'event', text: 'n2 of shop became primary' };
const keys = (list: { key: string }[]) => list.map((a) => a.key);

test('a problem is opened once, reminded after a day, and closed once', () => {
  store.sync(1000, [away]);
  store.sync(2000, [{ ...away, text: 'n1 of shop does not answer, 2 rounds' }]);
  expect(store.list({ open: true })).toMatchObject([{ key: away.key, openedAt: 1000, closedAt: null, text: 'n1 of shop does not answer, 2 rounds' }]);
  const [first] = store.unsent(3000, 24 * HOUR);
  expect(first).toMatchObject({ key: away.key, change: 'opened' });
  store.markSent([first!], 3000);
  expect(store.unsent(4000, 24 * HOUR)).toEqual([]);
  expect(store.unsent(3000 + 25 * HOUR, 24 * HOUR)).toMatchObject([{ change: 'reminder' }]);
  store.sync(5000, []);
  expect(store.list({ open: true })).toEqual([]);
  const solved = store.unsent(6000, 24 * HOUR);
  expect(solved).toMatchObject([{ key: away.key, change: 'solved', closedAt: 5000 }]);
  store.markSent(solved, 6000);
  expect(store.unsent(7000, 24 * HOUR)).toEqual([]);
  // It comes back: a new alert.
  store.sync(8000, [away]);
  expect(keys(store.unsent(9000, 24 * HOUR))).toEqual([away.key]);
});

test('unsent messages wait for a mail server, and a short problem is still reported', () => {
  store.sync(1000, [away]);
  store.sync(2000, []);
  expect(store.unsent(3000, 24 * HOUR)).toMatchObject([{ change: 'opened and solved', openedAt: 1000, closedAt: 2000 }]);
  store.saveMail({ host: 'h', port: 25, security: 'starttls', username: '', passwordSealed: null, sender: 's@example.com', recipients: ['r@example.com'] });
  store.setMailError('timeout');
  expect(store.mailError()).toBe('timeout');
  store.markSent(store.unsent(4000, 24 * HOUR), 4000);
  expect(store.mailError()).toBeNull();
  expect(store.unsent(5000, 24 * HOUR)).toEqual([]);
});

test('an event is sent once and never reported as solved', () => {
  store.sync(1000, [primary]);
  store.sync(2000, [primary]);
  expect(store.list({ open: true })).toEqual([]);
  const sent = store.unsent(3000, 24 * HOUR);
  expect(sent).toMatchObject([{ key: primary.key, change: 'happened' }]);
  store.markSent(sent, 3000);
  store.sync(4000, []);
  expect(store.unsent(5000, 24 * HOUR)).toEqual([]);
  expect(store.list({ open: false, limit: 10 })).toHaveLength(1);
});

test('mail and heartbeat settings', () => {
  expect(store.mail()).toBeUndefined();
  const mail = {
    host: 'smtp.example.com', port: 587, security: 'starttls' as const, username: 'u', passwordSealed: Buffer.from('p'),
    sender: 'dbpilot@example.com', recipients: ['a@example.com', 'b@example.com'],
  };
  store.saveMail(mail);
  store.saveMail({ ...mail, port: 465, security: 'tls' });
  expect(store.mail()).toEqual({ ...mail, port: 465, security: 'tls' });
  expect(store.heartbeat()).toBeUndefined();
  store.saveHeartbeat({ urlSealed: Buffer.from('u'), host: 'hc-ping.com' });
  expect(store.heartbeat()).toEqual({ urlSealed: Buffer.from('u'), host: 'hc-ping.com' });
  store.forgetHeartbeat();
  expect(store.heartbeat()).toBeUndefined();
});
