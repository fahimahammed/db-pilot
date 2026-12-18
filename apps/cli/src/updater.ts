/**
 * Updates dbpilot to a signed release. Runs as root, from the dbpilot-update service or by hand:
 *
 *   sudo dbpilot-update 1.3.0
 *
 * It stops dbpilot, copies its database, switches /opt/dbpilot/current and starts the new version.
 * When that does not answer with its version within 90 seconds, the old version and the copy come back.
 */
import { execFile } from 'node:child_process';
import { constants, copyFileSync, existsSync, lchownSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, closeSync, renameSync, rmSync, symlinkSync, writeFileSync, fstatSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isNewerVersion, readSignedManifest, verifyRelease } from '@dbpilot/core';

const run = promisify(execFile);
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** Older releases kept beside the running one, to go back by hand. */
const KEEP_OLDER = 2;
const DATABASE_FILES = ['dbpilot.db', 'dbpilot.db-wal', 'dbpilot.db-shm'];

export interface UpdaterDeps {
  /** Empty in production. Tests put everything under a folder. */
  root: string;
  publicKey: string;
  releasesUrl: string;
  download(url: string, file: string): Promise<void>;
  systemctl(...args: string[]): Promise<void>;
  /** The version that /api/health reports, or null when dbpilot does not answer. */
  health(): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
  healthWaitMs: number;
}
export interface UpdateResult {
  ok: boolean;
  version: string;
  from: string;
  by: string;
  at: number;
  error?: string;
}

const paths = (root: string) => ({
  opt: join(root, '/opt/dbpilot'),
  data: join(root, '/var/lib/dbpilot'),
  state: join(root, '/var/lib/dbpilot-update'),
});

/** Reads the request that the console wrote. The dbpilot user can write it, so it is not trusted. */
export function readRequest(file: string): { version: string; by: string } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('The update request is not valid');
    const buffer = Buffer.alloc(1024);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const request = JSON.parse(buffer.subarray(0, length).toString('utf8')) as { version?: unknown; by?: unknown };
    if (typeof request.version !== 'string' || !VERSION.test(request.version) || typeof request.by !== 'string' || request.by.length > 254) {
      throw new Error('The update request is not valid');
    }
    return { version: request.version, by: request.by.replace(/[^\w.@+-]/g, '') };
  } catch (error) {
    throw error instanceof SyntaxError ? new Error('The update request is not valid') : error;
  } finally {
    closeSync(fd);
  }
}

function lock(state: string): () => void {
  const file = join(state, 'lock');
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx' });
  } catch {
    const pid = Number(readFileSync(file, 'utf8'));
    let alive = false;
    try {
      alive = Number.isInteger(pid) && pid > 0 && process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) throw new Error('Another update is running');
    writeFileSync(file, String(process.pid));
  }
  return () => rmSync(file, { force: true });
}

/** Points `current` at a release in one step: a new link renamed over the old one. */
function pointAt(opt: string, version: string): void {
  const next = join(opt, `.current-${process.pid}`);
  rmSync(next, { force: true });
  symlinkSync(`releases/${version}`, next);
  renameSync(next, join(opt, 'current'));
}

/** Copies with cp -a: owner, mode and links stay as they are, and a link is never followed. */
const copy = (from: string, to: string) => run('cp', ['-a', from, to]);

async function copyDatabase(data: string, backup: string): Promise<void> {
  rmSync(backup, { recursive: true, force: true });
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  for (const name of DATABASE_FILES) {
    if (existsLink(join(data, name))) await copy(join(data, name), join(backup, name));
  }
}

const existsLink = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Creates `to` as a new file or link, never through one. The dbpilot user can write in the data folder,
 * so it could put a link at `to` after any check: O_CREAT with O_EXCL then fails instead of following it.
 */
export function putBack(from: string, to: string): void {
  const info = lstatSync(from);
  if (info.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else copyFileSync(from, to, constants.COPYFILE_EXCL);
  lchownSync(to, info.uid, info.gid);
}

/** Puts the copy back. Each file arrives under a new name and is renamed into place, so nothing is written through a link. */
function restoreDatabase(data: string, backup: string): void {
  for (const name of DATABASE_FILES) {
    const target = join(data, name);
    if (existsLink(join(backup, name))) {
      const temporary = join(data, `.restore-${process.pid}-${name}`);
      rmSync(temporary, { force: true });
      putBack(join(backup, name), temporary);
      renameSync(temporary, target);
    } else {
      rmSync(target, { force: true });
    }
  }
}

async function waitForVersion(deps: UpdaterDeps, version: string): Promise<boolean> {
  const step = 2000;
  for (let waited = 0; waited <= deps.healthWaitMs; waited += step) {
    if ((await deps.health().catch(() => null)) === version) return true;
    await deps.sleep(step);
  }
  return false;
}

function prune(opt: string, keep: string): void {
  const releases = join(opt, 'releases');
  const older = readdirSync(releases).filter((v) => VERSION.test(v) && v !== keep)
    .sort((a, b) => (isNewerVersion(a, b) ? -1 : isNewerVersion(b, a) ? 1 : 0));
  for (const old of older.slice(KEEP_OLDER)) rmSync(join(releases, old), { recursive: true, force: true });
}

export async function runUpdate(deps: UpdaterDeps, version: string, by: string): Promise<UpdateResult> {
  const { opt, data, state } = paths(deps.root);
  const from = readlinkSync(join(opt, 'current')).replace(/^releases\//, '');
  const result = (error?: string): UpdateResult => {
    const r: UpdateResult = { ok: error === undefined, version, from, by, at: deps.now(), ...(error !== undefined && { error }) };
    writeFileSync(join(state, 'result.json'), `${JSON.stringify(r)}\n`, { mode: 0o644 });
    return r;
  };
  let unlock: () => void;
  try {
    unlock = lock(state);
  } catch (error) {
    return { ok: false, version, from, by, at: deps.now(), error: (error as Error).message };
  }
  try {
    if (!VERSION.test(version)) return result(`${version} is not a version like 1.2.3`);
    if (!isNewerVersion(version, from)) return result(`${version} is not newer than ${from}, the running version`);

    // Everything is downloaded and checked while the old version still runs.
    const download = join(state, 'download', version);
    rmSync(download, { recursive: true, force: true });
    mkdirSync(download, { recursive: true, mode: 0o700 });
    const base = `${deps.releasesUrl}/v${version}`;
    await deps.download(`${base}/manifest.json`, join(download, 'manifest.json'));
    await deps.download(`${base}/manifest.sig`, join(download, 'manifest.sig'));
    const signed = readSignedManifest(download, deps.publicKey);
    if (signed.version !== version) return result(`The release on the server is ${signed.version}, not ${version}`);
    const program = `dbpilot-${version}-linux-x64.tar.gz`;
    const node = `node-v${signed.node}-linux-x64.tar.xz`;
    for (const name of [program, node]) {
      if (!signed.files.some((f) => f.path === name)) return result(`The release does not contain ${name}`);
      await deps.download(`${base}/${name}`, join(download, name));
    }
    verifyRelease(download, deps.publicKey);
    const target = join(opt, 'releases', version);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(join(target, 'node'), { recursive: true });
    await run('tar', ['-xzf', join(download, program), '-C', target, '--strip-components=1', '--no-same-owner']);
    await run('tar', ['-xJf', join(download, node), '-C', join(target, 'node'), '--strip-components=1', '--no-same-owner']);

    // From here, dbpilot is stopped. Every way out starts a version again.
    const backup = join(state, 'backups', `${from}-to-${version}`);
    await deps.systemctl('stop', 'dbpilot.service');
    try {
      await copyDatabase(data, backup);
    } catch (error) {
      await deps.systemctl('start', 'dbpilot.service');
      throw error;
    }
    let why = `${version} did not answer within ${Math.round(deps.healthWaitMs / 1000)} seconds`;
    try {
      pointAt(opt, version);
      await deps.systemctl('start', 'dbpilot.service');
      if (await waitForVersion(deps, version)) {
        prune(opt, version);
        rmSync(download, { recursive: true, force: true });
        return result();
      }
    } catch (error) {
      why = `${version} did not start: ${error instanceof Error ? error.message : String(error)}`;
    }
    // Whatever went wrong after the stop, the old version and its database come back.
    await deps.systemctl('stop', 'dbpilot.service').catch(() => {});
    restoreDatabase(data, backup);
    pointAt(opt, from);
    await deps.systemctl('start', 'dbpilot.service');
    return result(`${why}. dbpilot ${from} runs again, with the database from before the update`);
  } catch (error) {
    return result(error instanceof Error ? error.message : String(error));
  } finally {
    unlock();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (process.getuid?.() !== 0) throw new Error('Run it as root: sudo dbpilot-update <version>');
  const request = args[0] === '--request' ? readRequest(args[1] ?? '') : { version: args[0] ?? '', by: process.env['SUDO_USER'] ?? 'root' };
  const env = Object.fromEntries(readFileSync('/etc/dbpilot/env', 'utf8').split('\n').map((l) => l.split('=', 2)).filter((p) => p.length === 2));
  const port = Number(env['DBPILOT_PORT'] ?? 3000);
  const deps: UpdaterDeps = {
    root: '',
    publicKey: readFileSync('/opt/dbpilot/current/release-key.pem', 'utf8'),
    releasesUrl: process.env['DBPILOT_RELEASES'] ?? 'https://github.com/fahimahammed/db-pilot/releases/download',
    download: async (url, file) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      writeFileSync(file, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
    },
    systemctl: async (...a) => {
      await run('systemctl', a);
    },
    health: async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
      return response.ok ? ((await response.json()) as { version?: string }).version ?? null : null;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    healthWaitMs: 90_000,
  };
  const result = await runUpdate(deps, request.version, request.by);
  console.log(result.ok ? `dbpilot ${result.version} runs.` : `Error: ${result.error}`);
  process.exitCode = result.ok ? 0 : 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
