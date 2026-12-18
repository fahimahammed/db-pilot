import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signRelease } from '@dbpilot/core';
import { beforeEach, describe, expect, test } from 'vitest';
import { putBack, readRequest, runUpdate, type UpdaterDeps } from '../updater.ts';

const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey: String(publicKey.export({ type: 'spki', format: 'pem' })) };
};
const keys = keyPair();
const NODE = '26.13.0';

let work: string;
let root: string;
let server: string;
let calls: string[];
let running: string;
let deps: UpdaterDeps;
const opt = () => join(root, 'opt/dbpilot');
const db = () => join(root, 'var/lib/dbpilot/dbpilot.db');

/** A release on the download server, as small as can be. */
function publish(version: string, key = keys.privateKey) {
  const dir = join(server, `v${version}`);
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(join(work, 'stage-'));
  mkdirSync(join(stage, `dbpilot-${version}`));
  writeFileSync(join(stage, `dbpilot-${version}`, 'VERSION'), `${version}\n`);
  execFileSync('tar', ['-czf', join(dir, `dbpilot-${version}-linux-x64.tar.gz`), '-C', stage, `dbpilot-${version}`]);
  mkdirSync(join(stage, `node-v${NODE}-linux-x64`, 'bin'), { recursive: true });
  writeFileSync(join(stage, `node-v${NODE}-linux-x64`, 'bin', 'node'), 'node');
  execFileSync('tar', ['-cJf', join(dir, `node-v${NODE}-linux-x64.tar.xz`), '-C', stage, `node-v${NODE}-linux-x64`]);
  signRelease(dir, { version, node: NODE, createdAt: '' }, key);
  return dir;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'update-'));
  root = join(work, 'root');
  server = join(work, 'server');
  for (const v of ['1.0.0', '1.1.0', '1.2.0']) {
    mkdirSync(join(opt(), 'releases', v, 'node/bin'), { recursive: true });
    writeFileSync(join(opt(), 'releases', v, 'VERSION'), `${v}\n`);
  }
  symlinkSync('releases/1.2.0', join(opt(), 'current'));
  mkdirSync(join(root, 'var/lib/dbpilot'), { recursive: true });
  mkdirSync(join(root, 'var/lib/dbpilot-update/backups'), { recursive: true });
  writeFileSync(db(), 'the data of 1.2.0');
  calls = [];
  running = '1.2.0';
  deps = {
    root,
    publicKey: keys.publicKey,
    releasesUrl: 'https://releases.example.com',
    download: async (url, file) => {
      const path = join(server, url.replace('https://releases.example.com/', ''));
      if (!existsSync(path)) throw new Error(`404 ${url}`);
      copyFileSync(path, file);
    },
    systemctl: async (...args) => {
      calls.push(args.join(' '));
      if (args[0] === 'start') {
        running = readFileSync(join(opt(), 'current', 'VERSION'), 'utf8').trim();
        // The new version changes the database when it starts.
        if (running === '1.3.0') writeFileSync(db(), 'migrated by 1.3.0');
      }
    },
    health: async () => running,
    sleep: async () => {},
    now: () => 1_800_000_000_000,
    healthWaitMs: 90_000,
  };
});

describe('self-update', () => {
  test('a signed newer release replaces the running one, with a copy of the database, and two older ones are kept', async () => {
    publish('1.3.0');
    expect(await runUpdate(deps, '1.3.0', 'owner@example.com')).toMatchObject({ ok: true, from: '1.2.0', version: '1.3.0' });
    expect(readlinkSync(join(opt(), 'current'))).toBe('releases/1.3.0');
    expect(existsSync(join(opt(), 'releases/1.3.0/node/bin/node'))).toBe(true);
    expect(calls).toEqual(['stop dbpilot.service', 'start dbpilot.service']);
    expect(readFileSync(join(root, 'var/lib/dbpilot-update/backups/1.2.0-to-1.3.0/dbpilot.db'), 'utf8')).toBe('the data of 1.2.0');
    expect(readdirSync(join(opt(), 'releases')).sort()).toEqual(['1.1.0', '1.2.0', '1.3.0']);
    expect(JSON.parse(readFileSync(join(root, 'var/lib/dbpilot-update/result.json'), 'utf8'))).toMatchObject({ ok: true, version: '1.3.0', by: 'owner@example.com' });
  });

  test('a version that is not newer is refused, and nothing is stopped', async () => {
    publish('1.1.0');
    expect(await runUpdate(deps, '1.1.0', 'x')).toMatchObject({ ok: false, error: '1.1.0 is not newer than 1.2.0, the running version' });
    expect(calls).toEqual([]);
  });

  test('a release signed by another key is refused before dbpilot is stopped', async () => {
    publish('1.3.0', keyPair().privateKey);
    expect(await runUpdate(deps, '1.3.0', 'x')).toMatchObject({ ok: false, error: 'The release is not signed by the dbpilot release key' });
    expect(calls).toEqual([]);
    expect(readlinkSync(join(opt(), 'current'))).toBe('releases/1.2.0');
  });

  test('a changed file is refused before dbpilot is stopped', async () => {
    const dir = publish('1.3.0');
    writeFileSync(join(dir, 'dbpilot-1.3.0-linux-x64.tar.gz'), 'changed');
    expect(await runUpdate(deps, '1.3.0', 'x')).toMatchObject({ ok: false, error: 'dbpilot-1.3.0-linux-x64.tar.gz does not match the signed release' });
    expect(calls).toEqual([]);
  });

  test('a manifest of another version is refused', async () => {
    const dir = publish('1.4.0');
    const other = join(server, 'v1.3.0');
    mkdirSync(other);
    for (const f of readdirSync(dir)) copyFileSync(join(dir, f), join(other, f));
    expect(await runUpdate(deps, '1.3.0', 'x')).toMatchObject({ ok: false, error: 'The release on the server is 1.4.0, not 1.3.0' });
  });

  test('when the new version does not become healthy, the old version and its database come back', async () => {
    publish('1.3.0');
    deps.health = async () => (running === '1.3.0' ? null : running);
    const result = await runUpdate(deps, '1.3.0', 'x');
    expect(result).toMatchObject({
      ok: false, error: '1.3.0 did not answer within 90 seconds. dbpilot 1.2.0 runs again, with the database from before the update',
    });
    expect(calls).toEqual(['stop dbpilot.service', 'start dbpilot.service', 'stop dbpilot.service', 'start dbpilot.service']);
    expect(readlinkSync(join(opt(), 'current'))).toBe('releases/1.2.0');
    // The copy came back, and then 1.2.0 started on it.
    expect(readFileSync(db(), 'utf8')).toBe('the data of 1.2.0');
  });

  test('when the new version cannot even be started, the old one is put back too', async () => {
    publish('1.3.0');
    const start = deps.systemctl;
    let starts = 0;
    deps.systemctl = async (...args) => {
      if (args[0] === 'start' && ++starts === 1) {
        calls.push(args.join(' '));
        throw new Error('Job for dbpilot.service failed');
      }
      await start(...args);
    };
    expect(await runUpdate(deps, '1.3.0', 'x')).toMatchObject({ ok: false, error: expect.stringContaining('Job for dbpilot.service failed') });
    expect(readlinkSync(join(opt(), 'current'))).toBe('releases/1.2.0');
    expect(calls.at(-1)).toBe('start dbpilot.service');
    expect(running).toBe('1.2.0');
  });

  test('a database file that is a link is copied and put back as a link, never written through', async () => {
    const outside = join(work, 'outside');
    writeFileSync(outside, 'not dbpilot');
    writeFileSync(db(), '');
    const { rmSync } = await import('node:fs');
    rmSync(db());
    symlinkSync(outside, db());
    publish('1.3.0');
    deps.systemctl = async (...args) => { calls.push(args.join(' ')); };
    deps.health = async () => null;
    await runUpdate(deps, '1.3.0', 'x');
    expect(readFileSync(outside, 'utf8')).toBe('not dbpilot');
    expect(readlinkSync(db())).toBe(outside);
  });

  test('putting the copy back fails, and writes nothing, when a link appears at the new name', () => {
    // The dbpilot user can write in its data folder, so it can make this link after any check.
    const outside = join(work, 'outside');
    writeFileSync(outside, 'not dbpilot');
    const copy = join(work, 'copy.db');
    writeFileSync(copy, 'the data of 1.2.0');
    const temporary = join(root, 'var/lib/dbpilot/.restore-1-dbpilot.db');
    symlinkSync(outside, temporary);
    expect(() => putBack(copy, temporary)).toThrow(/EEXIST/);
    expect(readFileSync(outside, 'utf8')).toBe('not dbpilot');
  });

  test('two updates do not run at the same time', async () => {
    publish('1.3.0');
    writeFileSync(join(root, 'var/lib/dbpilot-update/lock'), String(process.pid));
    expect(await runUpdate(deps, '1.3.0', 'x')).toMatchObject({ ok: false, error: 'Another update is running' });
  });
});

describe('the request from the console', () => {
  test('is read only from a plain file with a version', () => {
    const file = join(work, 'request.json');
    writeFileSync(file, JSON.stringify({ version: '1.3.0', by: 'owner@example.com' }));
    expect(readRequest(file)).toEqual({ version: '1.3.0', by: 'owner@example.com' });
    writeFileSync(file, JSON.stringify({ version: '../1', by: 'x' }));
    expect(() => readRequest(file)).toThrow('The update request is not valid');
    const link = join(work, 'link.json');
    symlinkSync('/etc/hosts', link);
    expect(() => readRequest(link)).toThrow();
  });
});
