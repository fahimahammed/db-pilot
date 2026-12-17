import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { isNewerVersion, type Manifest, signRelease, verifyRelease } from '../release.ts';

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
};
const keys = pair();
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'release-'));
  writeFileSync(join(dir, 'dbpilot-1.2.0.tar.gz'), 'the program');
  writeFileSync(join(dir, 'node-v26.6.0-linux-x64.tar.xz'), 'node');
  writeFileSync(join(dir, 'install.sh'), '#!/bin/sh\n');
  signRelease(dir, { version: '1.2.0', node: '26.6.0', createdAt: '2026-12-17T00:00:00Z' }, keys.privateKey);
});

describe('signed releases', () => {
  test('a release that nobody changed is accepted, with the hash of every file', () => {
    const manifest: Manifest = verifyRelease(dir, keys.publicKey);
    expect(manifest).toMatchObject({ version: '1.2.0', node: '26.6.0' });
    expect(manifest.files.map((f) => f.path)).toEqual(['dbpilot-1.2.0.tar.gz', 'install.sh', 'node-v26.6.0-linux-x64.tar.xz']);
    expect(manifest.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a changed file is refused', () => {
    writeFileSync(join(dir, 'dbpilot-1.2.0.tar.gz'), 'the program, changed');
    expect(() => verifyRelease(dir, keys.publicKey)).toThrow('dbpilot-1.2.0.tar.gz does not match the signed release');
  });

  test('a missing file is refused', () => {
    rmSync(join(dir, 'install.sh'));
    expect(() => verifyRelease(dir, keys.publicKey)).toThrow('install.sh is missing from the release');
  });

  test('a changed manifest is refused', () => {
    const changed = { version: '9.0.0', node: '26.6.0', createdAt: '', files: [] };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(changed));
    expect(() => verifyRelease(dir, keys.publicKey)).toThrow('The release is not signed by the dbpilot release key');
  });

  test('a release signed by another key is refused', () => {
    expect(() => verifyRelease(dir, pair().publicKey)).toThrow('The release is not signed by the dbpilot release key');
  });

  test('a signed manifest cannot name a file outside the release', () => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'x'), 'x');
    const other = mkdtempSync(join(tmpdir(), 'release-'));
    writeFileSync(join(other, 'a'), 'a');
    // Signing refuses it too, so nobody ships one by mistake.
    expect(() => signRelease(other, { version: '1.0.0', node: '26.6.0', createdAt: '' }, keys.privateKey, ['../a'])).toThrow('outside the release');
  });
});

test.each([
  ['1.2.1', '1.2.0', true], ['1.10.0', '1.9.9', true], ['2.0.0', '1.99.99', true],
  ['1.2.0', '1.2.0', false], ['1.1.9', '1.2.0', false], ['1.2', '1.1.0', false], ['1.2.0-rc1', '1.1.0', false],
])('%s is newer than %s: %s', (a, b, newer) => expect(isNewerVersion(a, b)).toBe(newer));
