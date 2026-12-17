import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostKeyMismatchError, type RemoteSession } from '@dbpilot/core';
import { AccessStore, AuditStore, type Database, KeyRing, openDatabase, sealServerKey, ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type CliDeps, keyRecover, serverAdd, serverCheck, serverList, userReset } from '../commands.ts';

const KEY = 'PRIVATE-KEY-CONTENT-123';
const OUTPUT: Record<string, string> = {
  'cat /etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n',
  'uname -m': 'x86_64\n',
  'uname -r': '6.8.0-50-generic\n',
  'grep -c -w avx /proc/cpuinfo': '2\n',
  'cat /proc/meminfo': 'MemTotal: 4194304 kB\n',
  'df -PT -BM /var/lib/mongodb 2>/dev/null || df -PT -BM /var/lib': 'header\n/dev/vdb1 xfs 51200M 10240M 40960M 20% /var/lib\n',
  'ls -1 /boot': 'vmlinuz-6.8.0-50-generic\n',
  'timedatectl show -p NTPSynchronized --value': 'yes\n',
};

let dir: string;
let dataDir: string;
let keyPath: string;
let db: Database;
let output: string[];
let calls: string[];
let remote: Record<string, string>;
let deps: CliDeps;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  dataDir = join(dir, 'state');
  keyPath = join(dir, 'key');
  writeFileSync(keyPath, KEY, { mode: 0o600 });
  db = openDatabase(dataDir);
  output = [];
  calls = [];
  remote = { ...OUTPUT };
  const session: RemoteSession = {
    async exec(command) {
      const code = command === 'command -v mongod' ? 1 : 0;
      return { code, stdout: remote[command] ?? '', stderr: '' };
    },
    close: () => { calls.push('close'); },
    forward: async () => { throw new Error('not expected'); },
  };
  deps = {
    servers: new ServerStore(db),
    db,
    masterKeyFile: join(dir, 'master.key'),
    keys: () => KeyRing.open(db, join(dir, 'master.key')),
    scanHostKey: async () => { calls.push('scan'); return 'SHA256:abc'; },
    openSsh: async (target, expected) => {
      calls.push(`login ${target.username}@${target.host}:${target.port} ${expected}`);
      expect(target.privateKey).toBe(KEY);
      return session;
    },
    ask: async () => 'yes',
    print: (line) => { output.push(line); },
  };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const input = (change = {}) => ({
  name: 'db1', host: '10.0.0.5', port: '22', user: 'dbpilot', key: keyPath, ...change,
});
const printed = () => output.join('\n');

test('add saves after "yes"', async () => {
  let question = '';
  deps.ask = async (q) => { question = q; return 'yes'; };
  expect(await serverAdd(deps, input())).toBe(0);
  expect(printed()).toContain('SHA256:abc');
  expect(question).toContain('Does this match your server? (yes/no)');
  expect(calls).toEqual(['scan', 'login dbpilot@10.0.0.5:22 SHA256:abc', 'close']);
  expect(deps.servers.list()).toEqual([
    expect.objectContaining({ name: 'db1', port: 22, keyPath, hostKey: 'SHA256:abc' })]);
});

test.each(['no', '', 'y'])('add saves nothing after "%s"', async (answer) => {
  deps.ask = async () => answer;
  expect(await serverAdd(deps, input())).toBe(1);
  expect(calls).toEqual(['scan']);
  expect(deps.servers.list()).toEqual([]);
});

test('add saves nothing when login fails', async () => {
  deps.openSsh = async () => { throw new Error('login refused'); };
  expect(await serverAdd(deps, input())).toBe(1);
  expect(printed()).toContain('login refused');
  expect(deps.servers.list()).toEqual([]);
});

test('add refuses a key file others can read', async () => {
  chmodSync(keyPath, 0o644);
  expect(await serverAdd(deps, input())).toBe(1);
  expect(printed()).toContain('chmod 600');
  expect(calls).toEqual([]);
});

test('add explains a missing key file', async () => {
  expect(await serverAdd(deps, input({ key: join(dir, 'nope') }))).toBe(1);
  expect(printed()).toContain('nope');
});

test.each(['DB 1', '../x', '', '1db', 'a'.repeat(33)])('add refuses the name "%s"', async (name) => {
  expect(await serverAdd(deps, input({ name }))).toBe(1);
  expect(calls).toEqual([]);
});

test.each(['0', '65536', '22x', '', '2.5'])('add refuses port "%s"', async (port) => {
  expect(await serverAdd(deps, input({ port }))).toBe(1);
  expect(calls).toEqual([]);
});

test('add refuses a name that is already used before connecting', async () => {
  await serverAdd(deps, input());
  calls.length = 0;
  expect(await serverAdd(deps, input())).toBe(1);
  expect(printed()).toContain('already exists');
  expect(calls).toEqual([]);
});

test('list shows name, host and fingerprint', async () => {
  await serverAdd(deps, input());
  output.length = 0;
  expect(serverList(deps)).toBe(0);
  for (const part of ['db1', '10.0.0.5', 'SHA256:abc']) expect(printed()).toContain(part);
});

test('check exits 0 when ready', async () => {
  await serverAdd(deps, input());
  expect(await serverCheck(deps, 'db1')).toBe(0);
  expect(printed()).toContain('ready');
  expect(calls.at(-1)).toBe('close');
});

test('check exits 0 with only warnings', async () => {
  await serverAdd(deps, input());
  remote['cat /proc/meminfo'] = 'MemTotal: 3072000 kB\n';
  expect(await serverCheck(deps, 'db1')).toBe(0);
  expect(printed()).toMatch(/WARN.*memory/);
});

test('check exits 2 when blocked', async () => {
  await serverAdd(deps, input());
  remote['uname -r'] = '7.0.0-1021-aws\n';
  expect(await serverCheck(deps, 'db1')).toBe(2);
  expect(printed()).toMatch(/BLOCK.*7\.0\.0-1021-aws/);
});

test('check exits 1 and closes the connection when a fact is unreadable', async () => {
  await serverAdd(deps, input());
  calls.length = 0;
  remote['uname -r'] = '';
  expect(await serverCheck(deps, 'db1')).toBe(1);
  expect(printed()).toMatch(/could not read the kernel/i);
  expect(calls.at(-1)).toBe('close');
});

test('check reports a changed host key', async () => {
  await serverAdd(deps, input());
  deps.openSsh = async () => { throw new HostKeyMismatchError('showed SHA256:new'); };
  expect(await serverCheck(deps, 'db1')).toBe(1);
  expect(printed()).toContain('host key changed');
  expect(printed()).toContain("provider's console");
});

test('check explains an unknown server', async () => {
  expect(await serverCheck(deps, 'nope')).toBe(1);
  expect(printed()).toMatch(/nope.*not found/);
});

test('the private key is never stored or printed', async () => {
  await serverAdd(deps, input());
  await serverCheck(deps, 'db1');
  serverList(deps);
  expect(printed()).not.toContain(KEY);
  const files = readdirSync(dataDir);
  expect(files).toContain('dbpilot.db');
  for (const file of files) {
    expect(readFileSync(join(dataDir, file)).includes(KEY)).toBe(false);
  }
});

test.each([{ host: '' }, { host: 'a b' }, { user: '' }])('add refuses %o', async (change) => {
  expect(await serverAdd(deps, input(change))).toBe(1);
  expect(calls).toEqual([]);
});

test('text from a server cannot control the terminal', async () => {
  deps.scanHostKey = async () => {
    throw new Error(`bye\u001b[2J\r\nHost key: FAKE\u009b1m\u202e${'x'.repeat(5000)}`);
  };
  expect(await serverAdd(deps, input())).toBe(1);
  expect(output).toHaveLength(1);
  expect(printed()).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  expect(printed().length).toBeLessThan(1100);
});

test('check works for a server that was added through the API', async () => {
  const keySealed = sealServerKey(deps.keys(), 'id1', KEY);
  deps.servers.add({
    id: 'id1', name: 'db9', host: '10.0.0.9', port: 22, username: 'dbpilot',
    keyPath: null, keySealed, hostKey: 'SHA256:abc',
  });
  expect(await serverCheck(deps, 'db9')).toBe(0);
});

test('user reset gives a new invite and removes the old access', () => {
  const access = new AccessStore(db);
  const owner = access.createFirstOwner({ email: 'o@example.com', passwordHash: 'h' });
  const session = access.createSession(owner.id, 'full', Date.now(), 60_000);
  expect(userReset(deps, 'O@example.com')).toBe(0);
  const code = /Invite code: (\S+)/.exec(printed())?.[1] ?? '';
  expect(access.findSession(session, Date.now())).toBeUndefined();
  expect(access.useInvite(code, Date.now())).toBe(owner.id);
  expect(new AuditStore(db).list({ limit: 1 })[0]).toMatchObject({
    actor: 'local command', action: 'user.reset', target: 'o@example.com', result: 'ok',
  });
});

test('user reset explains an unknown email', () => {
  expect(userReset(deps, 'x@example.com')).toBe(1);
  expect(printed()).toMatch(/x@example\.com/);
});

test('key recover asks for the recovery key and makes a new master key', async () => {
  const keys = deps.keys();
  const sealed = keys.seal('a', 'x');
  const recoveryKey = keys.createRecoveryKey();
  rmSync(deps.masterKeyFile);
  deps.ask = async () => 'wrong';
  expect(await keyRecover(deps)).toBe(1);
  deps.ask = async () => recoveryKey;
  expect(await keyRecover(deps)).toBe(0);
  expect(deps.keys().unseal(sealed, 'x')).toBe('a');
  expect(printed()).not.toContain(recoveryKey);
});
