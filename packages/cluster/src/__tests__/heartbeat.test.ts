import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Database, KeyRing, openDatabase } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { checkHeartbeatUrl, Heartbeat } from '../heartbeat.ts';

let dir: string;
let db: Database;
let keys: KeyRing;
let calls: string[];
let answers: Record<string, string[]>;
let logs: string[];
const deps = () => ({
  db, keys, resolve: async (name: string) => answers[name] ?? [],
  fetch: (async (url: string) => {
    calls.push(String(url));
    return new Response('OK');
  }) as typeof fetch,
  log: (text: string) => void logs.push(text),
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-beat-'));
  db = openDatabase(join(dir, 'state'));
  keys = KeyRing.open(db, join(dir, 'master.key'));
  calls = [];
  logs = [];
  answers = { 'hc-ping.com': ['203.0.113.20'], 'evil.example.com': ['169.254.169.254'], 'inside.example.com': ['10.0.0.7'] };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});

const URL_ = 'https://hc-ping.com/5f0c8d6e-secret-part';

test.each([
  ['http://hc-ping.com/x', 'https://'],
  ['https://user:pw@hc-ping.com/x', 'without a user'],
  ['https://localhost/x', 'outside'],
  ['https://127.0.0.1/x', 'outside'],
  ['https://10.1.2.3/x', 'outside'],
  ['https://evil.example.com/x', 'outside'],
  ['https://inside.example.com/x', 'outside'],
  ['https://nowhere.example.com/x', 'does not resolve'],
  ['not a url', 'https://'],
])('%s is refused', async (url, reason) => {
  await expect(checkHeartbeatUrl(url, deps().resolve)).rejects.toThrow(reason);
});

test('beats only while the monitor works, and never logs the URL', async () => {
  const beat = new Heartbeat(deps());
  expect(await beat.beat(true)).toBe(false);
  await beat.save(URL_);
  expect(beat.state()).toEqual({ host: 'hc-ping.com', lastAt: null, error: null });
  expect(await beat.beat(true)).toBe(true);
  expect(calls).toEqual([URL_]);
  expect(await beat.beat(false)).toBe(false);
  expect(calls).toHaveLength(1);
  answers['hc-ping.com'] = ['127.0.0.1'];
  expect(await beat.beat(true)).toBe(false);
  expect(beat.state().error).toContain('outside');
  expect([...logs, beat.state().error].join()).not.toContain('secret-part');
});

test('a failed call is shown without the secret part', async () => {
  const beat = new Heartbeat({ ...deps(), fetch: (async () => { throw new Error(`getaddrinfo failed for ${URL_}`); }) as typeof fetch });
  await beat.save(URL_);
  expect(await beat.beat(true)).toBe(false);
  expect(beat.state().error).toBe('getaddrinfo failed for https://hc-ping.com/[hidden]');
});
