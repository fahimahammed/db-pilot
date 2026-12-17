import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AlertStore, type Database, KeyRing, openDatabase } from '@dbpilot/store';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Alerter, type ClusterView, compose, type Message, problemsOf } from '../alerts.ts';
import { secretContext } from '../tools.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 17, 10);
let dir: string;
let db: Database;
let keys: KeyRing;
let sent: Message[];
let mailDown: Error | null;
let alerter: Alerter;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-alerter-'));
  db = openDatabase(join(dir, 'state'));
  keys = KeyRing.open(db, join(dir, 'master.key'));
  sent = [];
  mailDown = null;
  alerter = new Alerter({ db, keys }, async (_settings, message) => {
    if (mailDown) throw mailDown;
    sent.push(message);
  });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});

const member = (name: string, change = {}) => ({
  nodeId: `node-${name}`, name, state: 'secondary' as const, votes: true, lagSeconds: 0, problem: null, isJoining: false,
  diskUsedPercent: 40, ...change,
});
const view = (change: Partial<ClusterView> = {}): ClusterView => ({
  id: 'c1', name: 'shop', level: 'high', problem: null,
  members: [member('n1', { state: 'primary' }), member('n2'), member('n3')],
  backupProblems: [], certificateExpiresAt: NOW + 90 * DAY, operation: null, election: null, ...change,
});
const saveMail = () => new AlertStore(db).saveMail({
  host: 'smtp.example.com', port: 587, security: 'starttls', username: 'u', passwordSealed: keys.seal('smtp-secret', secretContext.mail),
  sender: 'dbpilot@example.com', recipients: ['ops@example.com'],
});

describe('problems', () => {
  test('a healthy database has none', () => {
    expect(problemsOf(view(), NOW)).toEqual([]);
  });
  test('every kind is described with the database and the server', () => {
    const texts = problemsOf(view({
      level: 'stopped', problem: '2 of 3 voting servers do not work.',
      members: [member('n1', { state: 'away', problem: 'connection refused' }), member('n2', { lagSeconds: 45, diskUsedPercent: 91 }), member('n3', { lagSeconds: null })],
      backupProblems: ['The daily backup is late.'], certificateExpiresAt: NOW + 5 * DAY,
      operation: { id: 'o1', type: 'grow', status: 'failed', error: 'n4 cannot reach n1' },
      election: { term: 7, primary: 'n2', at: NOW - MINUTE },
    }), NOW).map((p) => [p.key, p.kind, p.text]);
    expect(texts).toEqual([
      ['c1:stopped', 'problem', 'shop: 2 of 3 voting servers do not work.'],
      ['c1:node-n1:away', 'problem', 'shop: n1 does not answer. connection refused'],
      ['c1:node-n2:lag', 'problem', 'shop: n2 is 45 seconds behind the primary.'],
      ['c1:node-n2:disk', 'problem', 'shop: the disk of n2 is 91% full.'],
      ['c1:backup', 'problem', 'shop: The daily backup is late.'],
      ['c1:certificate', 'problem', expect.stringContaining('shop: the certificate ends on 2026-12-22')],
      ['c1:operation:o1', 'problem', 'shop: the operation grow failed. n4 cannot reach n1'],
      ['c1:primary:7', 'event', 'shop: n2 became primary at 2026-12-17 09:59 UTC.'],
    ]);
  });
  test('an old election and a member that only joins are not news', () => {
    expect(problemsOf(view({
      election: { term: 1, primary: 'n1', at: NOW - 2 * 60 * MINUTE },
      members: [member('n1', { state: 'primary' }), member('n4', { state: 'copying', isJoining: true, lagSeconds: null })],
    }), NOW)).toEqual([]);
  });
});

describe('the alerter', () => {
  const away = view({ level: 'reduced', members: [member('n1', { state: 'primary' }), member('n2', { state: 'away' }), member('n3')] });

  test('a problem needs two rounds, writes stopping needs one, and one email tells both', async () => {
    saveMail();
    await alerter.round([away], NOW);
    expect(sent).toEqual([]);
    await alerter.round([away], NOW + MINUTE);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ subject: 'dbpilot: 1 new problem', text: expect.stringContaining('shop: n2 does not answer') });
    await alerter.round([away], NOW + 2 * MINUTE);
    expect(sent).toHaveLength(1);
    await alerter.round([view()], NOW + 3 * MINUTE);
    expect(sent[1]).toMatchObject({ subject: 'dbpilot: 1 solved', text: expect.stringMatching(/Solved:\n- shop: n2 does not answer/) });
    await alerter.round([view({ level: 'stopped', problem: 'No primary.' })], NOW + 4 * MINUTE);
    expect(sent[2]?.subject).toBe('dbpilot: 1 new problem');
  });

  test('a problem that is seen once is not news', async () => {
    saveMail();
    await alerter.round([away], NOW);
    await alerter.round([view()], NOW + MINUTE);
    expect(sent).toEqual([]);
    expect(new AlertStore(db).list({ open: false })).toEqual([]);
  });

  test('a mail server that is down keeps the alerts, and its error never shows the password', async () => {
    saveMail();
    mailDown = new Error('Invalid login for smtp-secret');
    await alerter.round([away], NOW);
    await alerter.round([away], NOW + MINUTE);
    expect(new AlertStore(db).mailError()).toBe('Invalid login for [hidden]');
    await alerter.round([view()], NOW + 2 * MINUTE);
    mailDown = null;
    await alerter.round([view()], NOW + 3 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/Was a problem, solved now:\n- shop: n2 does not answer/);
    expect(new AlertStore(db).mailError()).toBeNull();
  });

  test('after a restart of dbpilot, an open problem stays open', async () => {
    saveMail();
    await alerter.round([away], NOW);
    await alerter.round([away], NOW + MINUTE);
    const again = new Alerter({ db, keys }, async (_s, m) => void sent.push(m));
    await again.round([away], NOW + 2 * MINUTE);
    expect(new AlertStore(db).list({ open: true })).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  test('a reminder after a day, and events at once', async () => {
    saveMail();
    await alerter.round([away], NOW);
    await alerter.round([away], NOW + MINUTE);
    await alerter.round([{ ...away, election: { term: 3, primary: 'n3', at: NOW + DAY } }], NOW + DAY + 2 * MINUTE);
    expect(sent[1]).toMatchObject({ subject: 'dbpilot: 1 still open, 1 event' });
    expect(sent[1]?.text).toMatch(/Still open:\n- shop: n2 does not answer. \(since 2026-12-17 10:01 UTC\)/);
  });

  test('without mail settings, alerts are only kept', async () => {
    await alerter.round([away], NOW);
    await alerter.round([away], NOW + MINUTE);
    expect(new AlertStore(db).list({ open: true })).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test('a test message', async () => {
    saveMail();
    await alerter.test();
    expect(sent).toEqual([{ subject: 'dbpilot: test message', text: expect.stringContaining('This is a test') }]);
    mailDown = new Error('535 auth failed for u:smtp-secret');
    await expect(alerter.test()).rejects.toThrow('535 auth failed for u:[hidden]');
  });
});

test('one email has every change in order of importance', () => {
  const at = { openedAt: NOW, closedAt: null, id: 1, clusterId: 'c1' };
  const message = compose([
    { ...at, key: 'a', kind: 'problem', text: 'shop: A', change: 'opened' },
    { ...at, key: 'b', kind: 'problem', text: 'shop: B', change: 'opened' },
    { ...at, key: 'e', kind: 'event', text: 'shop: E', change: 'happened' },
  ]);
  expect(message.subject).toBe('dbpilot: 2 new problems, 1 event');
  expect(message.text).toMatch(/^New problems:\n- shop: A \(since 2026-12-17 10:00 UTC\)\n- shop: B .*\n\nHappened:\n- shop: E/);
});
