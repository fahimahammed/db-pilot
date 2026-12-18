/**
 * Builds a signed release in dist/release/<version>/. Run it on Ubuntu 24.04 x64, because
 * better-sqlite3 is built for the computer it is installed on.
 *
 *   node scripts/release.ts 1.2.0 /path/to/private.key /path/to/node-v26.13.0-linux-x64.tar.xz
 */
import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { signRelease, verifyRelease } from '../packages/core/src/release.ts';
import { installerFor } from './installer.ts';
import { sbom } from './sbom.ts';

export const NODE_VERSION = '26.13.0';
const GO_VERSION = '1.27.5';
const root = join(import.meta.dirname, '..');
const [version = '', keyPath = '', nodeTarball = ''] = process.argv.slice(2);
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });

if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Give the version, like 1.2.0');
if (!relative(root, resolve(keyPath)).startsWith('..')) throw new Error('The private key cannot be inside the repository');
if (basename(nodeTarball) !== `node-v${NODE_VERSION}-linux-x64.tar.xz`) throw new Error(`Give node-v${NODE_VERSION}-linux-x64.tar.xz`);
if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Build releases on Ubuntu 24.04 x64');
const key = readFileSync(keyPath);
// The key must belong to the public key that installed controllers trust.
const trusted = readFileSync(join(root, 'release-key.pem'), 'utf8');
if (createPublicKey(createPrivateKey(key)).export({ type: 'spki', format: 'pem' }) !== trusted) {
  throw new Error('This private key does not belong to release-key.pem');
}

run('pnpm', ['install', '--frozen-lockfile']);
run('pnpm', ['build']);
const out = join(root, 'dist', 'release', version);
const name = `dbpilot-${version}`;
const stage = join(root, 'dist', 'stage', name);
rmSync(out, { recursive: true, force: true });
rmSync(stage, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Only what runs: tracked source files without tests, the built console and the helpers.
const tracked = execFileSync('git', ['ls-files', ':(glob)apps/*/src/**', 'apps/*/package.json', ':(glob)packages/*/src/**', 'packages/*/package.json',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'release-key.pem', 'scripts/systemd', 'scripts/uninstall.sh'], { cwd: root, encoding: 'utf8' })
  // The console's source stays out, but its package.json stays in: the lock file names every package.
  .split('\n').filter((f) => f && !f.endsWith('.test.ts') && (!f.startsWith('apps/web/') || f === 'apps/web/package.json'));
for (const file of tracked) {
  mkdirSync(dirname(join(stage, file)), { recursive: true });
  copyFileSync(join(root, file), join(stage, file));
}
cpSync(join(root, 'apps/web/dist'), join(stage, 'apps/web/dist'), { recursive: true });
cpSync(join(root, 'helper/dist'), join(stage, 'helper/dist'), { recursive: true });
writeFileSync(join(stage, 'VERSION'), `${version}\n`);
run('pnpm', ['install', '--prod', '--frozen-lockfile', '--filter', '@dbpilot/api...', '--filter', '@dbpilot/cli...'], stage);
run('tar', ['--create', '--gzip', '--owner=0', '--group=0', '--file', join(out, `${name}-linux-x64.tar.gz`), '--directory', dirname(stage), name]);

copyFileSync(nodeTarball, join(out, basename(nodeTarball)));
writeFileSync(join(out, 'install.sh'), installerFor(trusted), { mode: 0o755 });
const goMod = readFileSync(join(root, 'helper', 'go.mod'), 'utf8');
const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
writeFileSync(join(out, 'sbom.json'), `${JSON.stringify(sbom({ version, lock, goMod, goVersion: GO_VERSION, node: NODE_VERSION }), null, 2)}\n`);
signRelease(out, { version, node: NODE_VERSION, createdAt: new Date().toISOString() }, key);
verifyRelease(out, trusted);
if (!existsSync(join(out, 'manifest.sig'))) throw new Error('The release was not signed');
console.log(`Signed release in ${out}`);
