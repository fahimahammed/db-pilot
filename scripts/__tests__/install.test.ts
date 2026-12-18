import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { signRelease } from '../../packages/core/src/release.ts';
import { installerFor } from '../installer.ts';

/** An OpenSSL that can verify Ed25519 with -rawin: version 3 or newer, not LibreSSL. */
// Full paths only: the stub in the test's bin folder runs this one, so a bare name would run itself forever.
const openssl = ['/usr/bin/openssl', '/opt/homebrew/bin/openssl', '/usr/local/opt/openssl/bin/openssl'].find((bin) => {
  const r = spawnSync(bin, ['version'], { encoding: 'utf8' });
  return r.status === 0 && /^OpenSSL [3-9]/.test(r.stdout);
});
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
};
const keys = keyPair();
const NODE = '26.13.0';

let work: string;
let root: string;
let release: string;
let log: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'install-'));
  root = join(work, 'root');
  release = join(work, 'release');
  log = join(work, 'calls.log');
  mkdirSync(join(root, 'etc'), { recursive: true });
  writeFileSync(join(root, 'etc', 'os-release'), 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n');
  mkdirSync(release);
  // A Node.js and a dbpilot as small as can be.
  const nodeDir = join(work, `node-v${NODE}-linux-x64`, 'bin');
  mkdirSync(nodeDir, { recursive: true });
  writeFileSync(join(nodeDir, 'node'), '#!/bin/sh\n');
  execFileSync('tar', ['-cJf', join(release, `node-v${NODE}-linux-x64.tar.xz`), '-C', work, `node-v${NODE}-linux-x64`]);
  const app = join(work, 'dbpilot-1.2.0');
  mkdirSync(join(app, 'scripts', 'systemd'), { recursive: true });
  for (const unit of ['dbpilot.service', 'dbpilot-update.service', 'dbpilot-update.path']) {
    writeFileSync(join(app, 'scripts', 'systemd', unit), readFileSync(join(import.meta.dirname, '..', 'systemd', unit)));
  }
  writeFileSync(join(app, 'VERSION'), '1.2.0\n');
  execFileSync('tar', ['-czf', join(release, 'dbpilot-1.2.0-linux-x64.tar.gz'), '-C', work, 'dbpilot-1.2.0']);
  writeFileSync(join(release, 'install.sh'), installerFor(String(keys.publicKey)));
  signRelease(release, { version: '1.2.0', node: NODE, createdAt: '' }, keys.privateKey);
  // Commands that would change the real computer only write down that they were called.
  const bin = join(work, 'bin');
  mkdirSync(bin);
  const stub = (name: string, body = '', logged = true) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${logged ? `echo "${name} $*" >> "${log}"` : ''}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('apt-get');
  stub('useradd');
  stub('chown');
  stub('systemctl');
  // These only read.
  stub('id', 'case "$1" in -u) echo 0;; *) exit 1;; esac', false);
  stub('uname', 'echo x86_64', false);
  stub('journalctl', 'echo "dbpilot is running at http://127.0.0.1:3000"; echo "Setup code: ABCD-EFGH-IJKL"');
  stub('sleep');
  if (openssl) writeFileSync(join(bin, 'openssl'), `#!/bin/sh\nexec ${openssl} "$@"\n`);
  chmodSync(join(bin, 'openssl'), 0o755);
});

const install = (...args: string[]) => spawnSync('sh', [join(release, 'install.sh'), ...args], {
  encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin`, DBPILOT_ROOT: root },
});
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');

test.skipIf(!openssl)('installs a verified release, starts it and prints the setup code', () => {
  const r = install('--domain', 'db.example.com');
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('Open https://db.example.com/ and enter this setup code to create the first owner: ABCD-EFGH-IJKL');
  expect(readlinkSync(join(root, 'opt/dbpilot/current'))).toBe('releases/1.2.0');
  expect(existsSync(join(root, 'opt/dbpilot/releases/1.2.0/node/bin/node'))).toBe(true);
  expect(readFileSync(join(root, 'opt/dbpilot/releases/1.2.0/VERSION'), 'utf8')).toBe('1.2.0\n');
  expect(readFileSync(join(root, 'etc/dbpilot/env'), 'utf8')).toBe(
    'DBPILOT_DATA_DIR=/var/lib/dbpilot\nDBPILOT_MASTER_KEY_FILE=/etc/dbpilot/keys/master.key\nDBPILOT_PORT=3000\nDBPILOT_PUBLIC_URL=https://db.example.com\n');
  expect(readFileSync(join(root, 'etc/caddy/Caddyfile'), 'utf8')).toContain('db.example.com {\n\treverse_proxy 127.0.0.1:3000\n}');
  expect(existsSync(join(root, 'etc/systemd/system/dbpilot-update.path'))).toBe(true);
  expect(readFileSync(join(root, 'usr/local/sbin/dbpilot-uninstall'), 'utf8')).toContain('exec sh /opt/dbpilot/current/scripts/uninstall.sh');
  expect(calls()).toContain('apt-get install -y -q caddy ca-certificates openssl xz-utils libatomic1');
  expect(calls()).toContain('useradd --system --home-dir /var/lib/dbpilot --shell /usr/sbin/nologin dbpilot');
  expect(calls()).toContain('systemctl enable --now dbpilot.service dbpilot-update.path');
  // A reinstall must not show the code of an earlier installation, which is still in the journal.
  expect(calls()).toMatch(/journalctl --unit dbpilot.service --since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d /);
});

test.skipIf(!openssl)('a changed file is refused before anything is installed', () => {
  writeFileSync(join(release, 'dbpilot-1.2.0-linux-x64.tar.gz'), 'not the signed program');
  const r = install('--domain', 'db.example.com');
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('dbpilot-1.2.0-linux-x64.tar.gz does not match the signed release');
  expect(calls()).toBe('');
  expect(existsSync(join(root, 'opt'))).toBe(false);
});

test.skipIf(!openssl)('a file missing from the release folder is named, before anything is installed', () => {
  rmSync(join(release, `node-v${NODE}-linux-x64.tar.xz`));
  const r = install('--domain', 'db.example.com');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining(`node-v${NODE}-linux-x64.tar.xz is missing from`)]);
  expect(calls()).toBe('');
});

test.skipIf(!openssl)('a release signed by another key is refused', () => {
  signRelease(release, { version: '1.2.0', node: NODE, createdAt: '' }, keyPair().privateKey);
  const r = install('--domain', 'db.example.com');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('not signed by the dbpilot release key')]);
  expect(calls()).toBe('');
});

test('another Ubuntu is refused', () => {
  writeFileSync(join(root, 'etc', 'os-release'), 'ID=ubuntu\nVERSION_ID="22.04"\n');
  const r = install('--domain', 'db.example.com');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('dbpilot runs on Ubuntu 24.04')]);
});

test('an existing installation and its data are never touched', () => {
  mkdirSync(join(root, 'var/lib/dbpilot'), { recursive: true });
  writeFileSync(join(root, 'var/lib/dbpilot/dbpilot.db'), 'precious');
  const r = install('--domain', 'db.example.com');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('dbpilot is already installed here. To update it, run: sudo dbpilot-update')]);
  expect(readFileSync(join(root, 'var/lib/dbpilot/dbpilot.db'), 'utf8')).toBe('precious');
  expect(calls()).toBe('');
});

test.each([[[]], [['--domain', 'not a name']], [['--domain', 'localhost']]])('a domain is required: %j', (args) => {
  const r = install(...args);
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('Give the domain of the console')]);
});

test('a Caddyfile with sites of its own is refused, before anything is installed', () => {
  mkdirSync(join(root, 'etc/caddy'), { recursive: true });
  writeFileSync(join(root, 'etc/caddy/Caddyfile'), 'shop.example.com {\n}\n');
  const r = install('--domain', 'db.example.com');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('/etc/caddy/Caddyfile has sites of its own')]);
  expect(calls()).toBe('');
});

test.skipIf(!openssl)('the Caddyfile that Ubuntu ships is replaced, and kept beside the new one', () => {
  mkdirSync(join(root, 'etc/caddy'), { recursive: true });
  writeFileSync(join(root, 'etc/caddy/Caddyfile'), ':80 {\n\troot * /usr/share/caddy\n\tfile_server\n}\n');
  expect(install('--domain', 'db.example.com').status).toBe(0);
  expect(readFileSync(join(root, 'etc/caddy/Caddyfile.before-dbpilot'), 'utf8')).toContain('/usr/share/caddy');
});
