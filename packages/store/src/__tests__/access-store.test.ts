import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictError, NotFoundError } from '@dbpilot/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { AccessStore, type User } from '../access-store.ts';
import { AuditStore } from '../audit-store.ts';
import { type Database, openDatabase } from '../database.ts';

let dir: string;
let db: Database;
let access: AccessStore;
let owner: User;
const HOUR = 3_600_000;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-'));
  db = openDatabase(dir);
  access = new AccessStore(db);
  owner = access.createFirstOwner({ email: 'Owner@example.com', passwordHash: 'h' });
  access.confirmTotp(owner.id, 1);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const everything = () =>
  ['users', 'sessions', 'invites', 'api_tokens', 'backup_codes']
    .map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()))
    .join('\n');

test('there is only one first owner', () => {
  expect(owner.role).toBe('owner');
  expect(access.hasUsers()).toBe(true);
  expect(() => access.createFirstOwner({ email: 'x@example.com', passwordHash: 'h' })).toThrow(ConflictError);
});

test('emails ignore upper and lower case', () => {
  expect(access.findByEmail('owner@EXAMPLE.com')?.id).toBe(owner.id);
  expect(() => access.createUser({ email: 'OWNER@example.com', role: 'viewer' })).toThrow(ConflictError);
});

test('users are listed without secrets', () => {
  access.createUser({ email: 'a@example.com', role: 'viewer' });
  expect(access.listUsers()).toEqual([
    expect.objectContaining({ email: 'a@example.com', role: 'viewer', ready: false }),
    expect.objectContaining({ email: 'Owner@example.com', role: 'owner', ready: true }),
  ]);
  expect(Object.keys(access.listUsers()[0] ?? {}).sort()).toEqual(['createdAt', 'email', 'id', 'ready', 'role']);
});

test('missing users are errors', () => {
  expect(() => access.getUser('nope')).toThrow(NotFoundError);
  expect(() => access.setRole('nope', 'viewer')).toThrow(NotFoundError);
  expect(() => access.removeUser('nope')).toThrow(NotFoundError);
  expect(() => access.resetUser('nope')).toThrow(NotFoundError);
});

test('the last working owner is protected', () => {
  const invited = access.createUser({ email: 'b@example.com', role: 'owner' });
  expect(() => access.setRole(owner.id, 'operator')).toThrow(ConflictError);
  expect(() => access.removeUser(owner.id)).toThrow(ConflictError);
  access.setPassword(invited.id, 'h');
  access.confirmTotp(invited.id, 1);
  access.setRole(owner.id, 'operator');
  expect(access.getUser(owner.id).role).toBe('operator');
  expect(() => access.removeUser(invited.id)).toThrow(ConflictError);
});

test('sessions expire and can be ended', () => {
  const token = access.createSession(owner.id, 'full', 0, HOUR);
  expect(access.findSession(token, HOUR - 1)).toMatchObject({ level: 'full', user: { id: owner.id } });
  expect(access.findSession(token, HOUR)).toBeUndefined();
  expect(access.findSession('wrong', 0)).toBeUndefined();
  access.endSession(token);
  expect(access.findSession(token, 0)).toBeUndefined();
});

test('all sessions of a user can be ended at once', () => {
  const tokens = [1, 2].map(() => access.createSession(owner.id, 'full', 0, HOUR));
  access.endSessions(owner.id);
  for (const t of tokens) expect(access.findSession(t, 0)).toBeUndefined();
});

test('a token has an expiry and can be removed', () => {
  const { id, token } = access.createToken({ userId: owner.id, name: 'ci', role: 'operator' }, 0, HOUR);
  expect(token).toMatch(/^dbp_[\w-]{43}$/);
  expect(access.findToken(token, HOUR - 1)).toMatchObject({ id, role: 'operator', user: { id: owner.id } });
  expect(access.findToken(token, HOUR)).toBeUndefined();
  access.removeToken(id, owner.id);
  expect(access.findToken(token, 0)).toBeUndefined();
});

test("a token never has more rights than its user's role now", () => {
  const user = access.createUser({ email: 'b@example.com', role: 'operator' });
  const { token } = access.createToken({ userId: user.id, name: 'ci', role: 'operator' }, 0, HOUR);
  access.setRole(user.id, 'viewer');
  expect(access.findToken(token, 0)?.role).toBe('viewer');
  expect(() => access.createToken({ userId: user.id, name: 'x', role: 'operator' }, 0, HOUR)).toThrow(ConflictError);
});

test('a user can remove only their own tokens', () => {
  const user = access.createUser({ email: 'b@example.com', role: 'viewer' });
  const { id } = access.createToken({ userId: owner.id, name: 'ci', role: 'viewer' }, 0, HOUR);
  expect(() => access.removeToken(id, user.id)).toThrow(NotFoundError);
  expect(access.listTokens(user.id)).toEqual([]);
  expect(access.listTokens()).toEqual([expect.objectContaining({ id, name: 'ci', email: 'Owner@example.com' })]);
  access.removeToken(id);
  expect(access.listTokens()).toEqual([]);
});

test.each(['remove', 'reset'] as const)('%s ends the sessions and tokens of a user', (action) => {
  const user = access.createUser({ email: 'b@example.com', role: 'viewer' });
  const session = access.createSession(user.id, 'full', 0, HOUR);
  const { token } = access.createToken({ userId: user.id, name: 'ci', role: 'viewer' }, 0, HOUR);
  access.setPassword(user.id, 'h');
  access.setTotpSecret(user.id, Buffer.from('x'));
  access.confirmTotp(user.id, 5);
  const [code = ''] = access.createBackupCodes(user.id);
  if (action === 'remove') access.removeUser(user.id);
  else access.resetUser(user.id);
  expect(access.findSession(session, 0)).toBeUndefined();
  expect(access.findToken(token, 0)).toBeUndefined();
  expect(access.useBackupCode(user.id, code)).toBe(false);
  if (action === 'reset') {
    expect(access.findByEmail('b@example.com')).toMatchObject({
      passwordHash: null, totpSealed: null, totpConfirmed: false, totpLastStep: 0,
    });
  }
});

test('an invite works once, before it expires, and a new one replaces it', () => {
  const user = access.createUser({ email: 'b@example.com', role: 'viewer' });
  const old = access.createInvite(user.id, 0, HOUR);
  const code = access.createInvite(user.id, 0, HOUR);
  expect(access.useInvite(old, 0)).toBeUndefined();
  expect(access.useInvite(code, HOUR)).toBeUndefined();
  expect(access.useInvite(code, HOUR - 1)).toBe(user.id);
  expect(access.useInvite(code, 0)).toBeUndefined();
});

test('a 2FA step can be used once', () => {
  expect(access.useTotpStep(owner.id, 1)).toBe(false);
  expect(access.useTotpStep(owner.id, 2)).toBe(true);
  expect(access.useTotpStep(owner.id, 2)).toBe(false);
});

test('a backup code works once, however it is typed', () => {
  const codes = access.createBackupCodes(owner.id);
  expect(new Set(codes).size).toBe(10);
  const [first = '', second = ''] = codes;
  expect(first).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
  expect(access.useBackupCode(owner.id, ` ${first.toLowerCase().replaceAll('-', ' ')}`)).toBe(true);
  expect(access.useBackupCode(owner.id, first)).toBe(false);
  access.createBackupCodes(owner.id);
  expect(access.useBackupCode(owner.id, second)).toBe(false);
});

test('failures are counted per key and time window', () => {
  access.addFailure('a', 0);
  access.addFailure('a', 1000);
  access.addFailure('b', 1000);
  expect(access.countFailures('a', 0)).toBe(2);
  expect(access.countFailures('a', 1)).toBe(1);
  access.removeFailure(access.addFailure('a', 1000));
  expect(access.countFailures('a', 0)).toBe(2);
  access.clearFailures('a');
  expect(access.countFailures('a', 0)).toBe(0);
  expect(access.countFailures('b', 0)).toBe(1);
});

test('no usable code or token is stored', () => {
  const secrets = [
    access.createSession(owner.id, 'full', 0, HOUR),
    access.createInvite(owner.id, 0, HOUR),
    access.createToken({ userId: owner.id, name: 'ci', role: 'viewer' }, 0, HOUR).token,
    ...access.createBackupCodes(owner.id),
  ];
  const stored = everything();
  for (const s of secrets) {
    expect(stored).not.toContain(s);
    expect(stored).not.toContain(s.replaceAll('-', ''));
  }
});

test('audit records are listed newest first, in pages', () => {
  const audit = new AuditStore(db);
  for (const action of ['a', 'b', 'c']) audit.record({ actor: 'me', action, result: 'ok' });
  const first = audit.list({ limit: 2 });
  expect(first.map((e) => e.action)).toEqual(['c', 'b']);
  expect(first[0]).toMatchObject({ actor: 'me', actorId: null, tokenId: null, ip: null, target: null, result: 'ok' });
  expect(audit.list({ limit: 2, before: first[1]?.id }).map((e) => e.action)).toEqual(['a']);
});
