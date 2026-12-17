import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Database, openDatabase } from '../database.ts';
import { KeyRing } from '../key-ring.ts';

let dir: string;
let db: Database;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  db = openDatabase(join(dir, 'state'));
  file = join(dir, 'keys', 'master.key');
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('opens again and reads what it sealed', () => {
  const sealed = KeyRing.open(db, file).seal('pässword', 'user:1');
  expect(sealed.includes('pässword')).toBe(false);
  expect(KeyRing.open(db, file).unseal(sealed, 'user:1')).toBe('pässword');
});

test('the same text never gives the same output', () => {
  const keys = KeyRing.open(db, file);
  expect(keys.seal('a', 'x').equals(keys.seal('a', 'x'))).toBe(false);
});

test('a sealed value cannot be moved to another place', () => {
  const keys = KeyRing.open(db, file);
  const sealed = keys.seal('a', 'user:1');
  expect(() => keys.unseal(sealed, 'user:2')).toThrow(/decrypt/);
});

test('every changed byte is noticed', () => {
  const keys = KeyRing.open(db, file);
  const sealed = keys.seal('abc', 'x');
  for (let i = 0; i < sealed.length; i++) {
    const changed = Buffer.from(sealed);
    changed[i] = (changed[i] ?? 0) ^ 1;
    expect(() => keys.unseal(changed, 'x')).toThrow(/decrypt/);
  }
  expect(() => keys.unseal(Buffer.alloc(3), 'x')).toThrow(/decrypt/);
});

test('the master key file is private and is not in the database', () => {
  KeyRing.open(db, file);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  expect(key).toHaveLength(32);
  expect(readFileSync(join(dir, 'state', 'dbpilot.db')).includes(key)).toBe(false);
});

test('refuses a key file that others can read', () => {
  KeyRing.open(db, file);
  chmodSync(file, 0o644);
  expect(() => KeyRing.open(db, file)).toThrow(/chmod 600/);
});

test('a lost master key is an error, and no new key is made', () => {
  KeyRing.open(db, file);
  rmSync(file);
  expect(() => KeyRing.open(db, file)).toThrow(/key recover/);
  expect(existsSync(file)).toBe(false);
});

test.each([Buffer.alloc(32, 7).toString('base64'), 'short', ''])('a wrong master key is an error: "%s"', (text) => {
  KeyRing.open(db, file);
  writeFileSync(file, text);
  expect(() => KeyRing.open(db, file)).toThrow(/master key/i);
  expect(readFileSync(file, 'utf8')).toBe(text);
});

test('the recovery key replaces a lost master key', () => {
  const keys = KeyRing.open(db, file);
  const sealed = keys.seal('a', 'x');
  const recoveryKey = keys.createRecoveryKey();
  renameSync(file, `${file}.lost`);
  const recovered = KeyRing.recover(db, file, ` ${recoveryKey.toLowerCase()}\n`);
  expect(recovered.unseal(sealed, 'x')).toBe('a');
  expect(KeyRing.open(db, file).unseal(sealed, 'x')).toBe('a');
  expect(readFileSync(file, 'utf8')).not.toBe(readFileSync(`${file}.lost`, 'utf8'));
});

test('recovery never overwrites a key file', () => {
  const recoveryKey = KeyRing.open(db, file).createRecoveryKey();
  const before = readFileSync(file, 'utf8');
  expect(() => KeyRing.recover(db, file, recoveryKey)).toThrow(/already exists/);
  expect(readFileSync(file, 'utf8')).toBe(before);
});

test('a wrong or replaced recovery key changes nothing', () => {
  const keys = KeyRing.open(db, file);
  const first = keys.createRecoveryKey();
  keys.createRecoveryKey();
  renameSync(file, `${file}.lost`);
  for (const wrong of [first, '', 'hello', 'AB'.repeat(32)]) {
    expect(() => KeyRing.recover(db, file, wrong)).toThrow(/recovery key/i);
    expect(existsSync(file)).toBe(false);
  }
  renameSync(`${file}.lost`, file);
  expect(() => KeyRing.open(db, file)).not.toThrow();
});

test('recovery without a recovery key explains why', () => {
  KeyRing.open(db, file);
  rmSync(file);
  expect(() => KeyRing.recover(db, file, 'AB'.repeat(32))).toThrow(/no recovery key/i);
});

describe('controller snapshot', () => {
  test('opens with the recovery key alone', () => {
    const keys = KeyRing.open(db, file);
    const recoveryKey = keys.createRecoveryKey();
    const sealed = keys.sealSnapshot(Buffer.from('the database'));
    expect(sealed.includes('the database')).toBe(false);
    expect(KeyRing.openSnapshot(sealed, recoveryKey.toLowerCase()).toString()).toBe('the database');
  });

  test('refuses another key, a changed file and something else', () => {
    const keys = KeyRing.open(db, file);
    const recoveryKey = keys.createRecoveryKey();
    const sealed = keys.sealSnapshot(Buffer.from('the database'));
    expect(() => KeyRing.openSnapshot(sealed, '0'.repeat(64))).toThrow('does not match');
    for (const at of [0, 20, sealed.length - 1]) {
      const changed = Buffer.from(sealed);
      changed[at] = (changed[at] ?? 0) ^ 1;
      expect(() => KeyRing.openSnapshot(changed, recoveryKey)).toThrow();
    }
    expect(() => KeyRing.openSnapshot(Buffer.from('hello'), recoveryKey)).toThrow('not a controller backup');
  });

  test('is not made without a recovery key, because nobody could open it', () =>
    expect(() => KeyRing.open(db, file).sealSnapshot(Buffer.from('x'))).toThrow('Create a recovery key first'));
});
