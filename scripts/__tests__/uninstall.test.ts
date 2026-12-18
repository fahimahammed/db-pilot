import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', 'uninstall.sh');
const DATA = ['var/lib/dbpilot/dbpilot.db', 'var/lib/dbpilot/.ssh/dbpilot_lab', 'etc/dbpilot/keys/master.key', 'etc/dbpilot/env', 'var/lib/dbpilot-update/backups/copy.db'];
const PROGRAM = ['opt/dbpilot/current/VERSION', 'etc/systemd/system/dbpilot.service', 'etc/systemd/system/dbpilot-update.path',
  'etc/systemd/system/dbpilot-update.service', 'usr/local/bin/dbpilot', 'usr/local/sbin/dbpilot-update', 'usr/local/sbin/dbpilot-uninstall'];

let work: string;
let root: string;
let log: string;
let uid: string;

const put = (path: string, content = 'x') => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
};
const has = (path: string) => existsSync(join(root, path));

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'uninstall-'));
  root = join(work, 'root');
  log = join(work, 'calls.log');
  uid = '0';
  for (const path of [...DATA, ...PROGRAM]) put(path);
  put('etc/caddy/Caddyfile', '# Written by the dbpilot installer\ndb.example.com {\n}\n');
  put('etc/caddy/Caddyfile.before-dbpilot', ':80 {\n\troot * /usr/share/caddy\n}\n');
  put('etc/other.conf', 'not dbpilot');
  // Commands that would change the real computer only write down that they were called.
  const bin = join(work, 'bin');
  mkdirSync(bin);
  const stub = (name: string, body = '', logged = true) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${logged ? `echo "${name} $*" >> "${log}"` : ''}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('systemctl');
  stub('userdel');
  stub('id', `case "$1" in -u) cat "${join(work, 'uid')}";; *) exit 0;; esac`, false);
});

const uninstall = (answer: string, ...args: string[]) => {
  writeFileSync(join(work, 'uid'), uid);
  return spawnSync('sh', [SCRIPT, ...args], {
    input: answer, encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`, DBPILOT_ROOT: root },
  });
};
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');

test('warns, and changes nothing without the typed confirmation', () => {
  for (const answer of ['', 'yes\n', 'y\n', 'Uninstall dbpilot\n']) {
    const r = uninstall(answer);
    expect(r.stdout).toContain('WARNING');
    expect(r.stdout).toContain('cannot be undone');
    expect(r.stdout).toContain('MongoDB keeps running on the database servers');
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('Not confirmed. Nothing was changed.')]);
  }
  expect(calls()).toBe('');
  for (const path of [...DATA, ...PROGRAM]) expect(has(path)).toBe(true);
});

test('removes the program, the services, the data and the user, and puts the old Caddyfile back', () => {
  const r = uninstall('uninstall dbpilot\n');
  expect([r.status, r.stderr]).toEqual([0, '']);
  expect(r.stdout).toContain('dbpilot is removed from this server.');
  for (const path of [...DATA, ...PROGRAM]) expect(has(path), path).toBe(false);
  expect(has('opt/dbpilot')).toBe(false);
  expect(readFileSync(join(root, 'etc/caddy/Caddyfile'), 'utf8')).toContain('/usr/share/caddy');
  expect(has('etc/caddy/Caddyfile.before-dbpilot')).toBe(false);
  expect(readFileSync(join(root, 'etc/other.conf'), 'utf8')).toBe('not dbpilot');
  expect(calls()).toContain('systemctl disable --now dbpilot.service dbpilot-update.path');
  expect(calls()).toContain('systemctl daemon-reload');
  expect(calls()).toContain('systemctl reload-or-restart caddy.service');
  expect(calls()).toContain('userdel dbpilot');
});

test('without an older Caddyfile, the one dbpilot wrote is removed', () => {
  rmSync(join(root, 'etc/caddy/Caddyfile.before-dbpilot'));
  expect(uninstall('uninstall dbpilot\n').status).toBe(0);
  expect(has('etc/caddy/Caddyfile')).toBe(false);
});

test('a Caddyfile that dbpilot did not write is left alone', () => {
  put('etc/caddy/Caddyfile', 'shop.example.com {\n}\n');
  expect(uninstall('uninstall dbpilot\n').status).toBe(0);
  expect(readFileSync(join(root, 'etc/caddy/Caddyfile'), 'utf8')).toBe('shop.example.com {\n}\n');
  expect(calls()).not.toContain('caddy');
});

test('--keep-data removes the program but keeps the data, the keys and the user', () => {
  const r = uninstall('uninstall dbpilot\n', '--keep-data');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('The installer refuses to run while /var/lib/dbpilot/dbpilot.db exists');
  for (const path of PROGRAM) expect(has(path), path).toBe(false);
  for (const path of DATA) expect(has(path), path).toBe(true);
  expect(calls()).not.toContain('userdel');
});

test('refuses without root, before the warning', () => {
  uid = '1000';
  const r = uninstall('uninstall dbpilot\n');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('Run it as root')]);
  expect(has('var/lib/dbpilot/dbpilot.db')).toBe(true);
});

test('says so when dbpilot is not installed', () => {
  for (const dir of ['opt/dbpilot', 'var/lib/dbpilot', 'etc/dbpilot']) rmSync(join(root, dir), { recursive: true });
  const r = uninstall('uninstall dbpilot\n');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('dbpilot is not installed here')]);
  expect(calls()).toBe('');
});

test('an unknown option is refused', () => {
  expect(uninstall('uninstall dbpilot\n', '--force').stderr).toContain('Unknown option --force');
  expect(has('var/lib/dbpilot/dbpilot.db')).toBe(true);
});
