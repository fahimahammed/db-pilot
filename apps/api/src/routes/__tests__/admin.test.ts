import { afterEach, beforeEach, expect, test } from 'vitest';
import { KeyRing } from '@dbpilot/store';
import { join } from 'node:path';
import { PASSWORD, type TestApp, testApp } from '../../testing.ts';

let t: TestApp;
let owner: ReturnType<TestApp['user']>;
beforeEach(async () => {
  t = await testApp();
  owner = t.user('owner');
});
afterEach(() => t.close());
const asOwner = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) =>
  t.call(method, url, { cookie: owner.cookie, body });
const actions = () => t.audit.list({ limit: 20 }).map((e) => `${e.action} ${e.target} ${e.result}`);

test('an owner invites a user, who can then sign in', async () => {
  const created = await asOwner('POST', '/api/users', { email: 'new@example.com', role: 'viewer' });
  expect(created).toMatchObject({ status: 201, body: { user: { email: 'new@example.com', ready: false } } });
  const accepted = await t.call('POST', '/api/invites/accept', {
    body: { code: created.body.inviteCode, password: PASSWORD },
  });
  expect(accepted.status).toBe(200);
  const list = await asOwner('GET', '/api/users');
  expect(list.body.users).toHaveLength(2);
  expect(list.text).not.toMatch(/hash|totp|inviteCode/i);
  expect((await asOwner('POST', '/api/users', { email: 'NEW@example.com', role: 'viewer' })).status).toBe(409);
  expect(actions()).toContain('user.create new@example.com ok');
  expect(JSON.stringify(t.audit.list({ limit: 20 }))).not.toContain(created.body.inviteCode);
});

test('a lower role applies at once to the session and the token', async () => {
  const user = t.user('operator');
  expect((await t.call('GET', '/api/audit', { cookie: user.cookie })).status).toBe(200);
  expect((await asOwner('PATCH', `/api/users/${user.id}`, { role: 'viewer' })).status).toBe(204);
  expect((await t.call('GET', '/api/audit', { cookie: user.cookie })).status).toBe(403);
  expect((await t.call('GET', '/api/audit', { token: user.token })).status).toBe(403);
});

test.each(['remove', 'reset'])('%s signs a user out everywhere at once', async (what) => {
  const user = t.user('operator');
  const response = what === 'remove'
    ? await asOwner('DELETE', `/api/users/${user.id}`)
    : await asOwner('POST', `/api/users/${user.id}/reset`);
  expect(response.status).toBe(what === 'remove' ? 204 : 200);
  expect((await t.call('GET', '/api/session', { cookie: user.cookie })).status).toBe(401);
  expect((await t.call('GET', '/api/session', { token: user.token })).status).toBe(401);
  if (what === 'reset') {
    const accepted = await t.call('POST', '/api/invites/accept', {
      body: { code: response.body.inviteCode, password: PASSWORD },
    });
    expect(accepted.body).toEqual({ next: 'enroll_2fa' });
  }
});

test('the last owner stays, and a refused change is not recorded as done', async () => {
  expect((await asOwner('PATCH', `/api/users/${owner.id}`, { role: 'viewer' })).status).toBe(409);
  expect((await asOwner('DELETE', `/api/users/${owner.id}`)).status).toBe(409);
  expect(actions()).toEqual([]);
});

test('unknown users are 404', async () => {
  expect((await asOwner('DELETE', '/api/users/nope')).status).toBe(404);
  expect((await asOwner('PATCH', '/api/users/nope', { role: 'viewer' })).status).toBe(404);
  expect((await asOwner('POST', '/api/users/nope/reset')).status).toBe(404);
});

test('a token is shown once and stops when it is removed', async () => {
  const created = await asOwner('POST', '/api/tokens', { name: 'ci', role: 'viewer', expiresInDays: 30 });
  expect(created.status).toBe(201);
  const { id, token } = created.body;
  expect((await t.call('GET', '/api/session', { token })).body.role).toBe('viewer');
  const list = await asOwner('GET', '/api/tokens');
  expect(list.body.tokens).toContainEqual(expect.objectContaining({ id, name: 'ci', role: 'viewer' }));
  expect(list.text).not.toContain(token);
  expect((await asOwner('DELETE', `/api/tokens/${id}`)).status).toBe(204);
  expect((await t.call('GET', '/api/session', { token })).status).toBe(401);
  expect(actions()).toEqual(['token.remove ci ok', 'token.create ci ok']);
});

test.each([0, 366, 1.5])('a token cannot last %d days', async (expiresInDays) =>
  expect((await asOwner('POST', '/api/tokens', { name: 'ci', role: 'viewer', expiresInDays })).status).toBe(400));

test('users see and remove only their own tokens, the owner all', async () => {
  const viewer = t.user('viewer');
  const own = await t.call('GET', '/api/tokens', { cookie: viewer.cookie });
  expect(own.body.tokens.map((x: { email: string }) => x.email)).toEqual([viewer.email]);
  const all = await asOwner('GET', '/api/tokens');
  expect(all.body.tokens).toHaveLength(2);
  const idOf = (email: string) => all.body.tokens.find((x: { email: string }) => x.email === email).id;
  expect((await t.call('DELETE', `/api/tokens/${idOf(owner.email)}`, { cookie: viewer.cookie })).status).toBe(404);
  expect((await asOwner('DELETE', `/api/tokens/${idOf(viewer.email)}`)).status).toBe(204);
});

test('a token cannot have more rights than its user', async () => {
  const viewer = t.user('viewer');
  const response = await t.call('POST', '/api/tokens', {
    cookie: viewer.cookie, body: { name: 'x', role: 'owner', expiresInDays: 1 },
  });
  expect(response.status).toBe(409);
});

test('the audit log has pages', async () => {
  for (const name of ['a', 'b', 'c']) await asOwner('POST', '/api/tokens', { name, role: 'viewer', expiresInDays: 1 });
  const first = await asOwner('GET', '/api/audit?limit=2');
  expect(first.body.events.map((e: { target: string }) => e.target)).toEqual(['c', 'b']);
  expect(first.body.events[0]).toMatchObject({ actor: owner.email, action: 'token.create', result: 'ok' });
  const next = await asOwner('GET', `/api/audit?limit=2&before=${first.body.events[1].id}`);
  expect(next.body.events.map((e: { target: string }) => e.target)).toEqual(['a']);
  expect((await asOwner('GET', '/api/audit?limit=1000')).status).toBe(400);
});

test('the recovery key from the API really recovers the secrets', async () => {
  const sealed = t.keys.seal('a', 'x');
  const { status, body } = await asOwner('POST', '/api/recovery-key');
  expect(status).toBe(201);
  const recovered = KeyRing.recover(t.db, join(t.dir, 'new.key'), body.recoveryKey);
  expect(recovered.unseal(sealed, 'x')).toBe('a');
  expect(actions()).toEqual(['recovery_key.create null ok']);
});

test('a recovery key is replaced only on purpose', async () => {
  const first = (await asOwner('POST', '/api/recovery-key')).body.recoveryKey;
  for (const body of [undefined, { replace: false }]) {
    expect((await asOwner('POST', '/api/recovery-key', body)).status).toBe(409);
  }
  KeyRing.recover(t.db, join(t.dir, 'new.key'), first);
  expect((await asOwner('POST', '/api/recovery-key', { replace: true })).status).toBe(201);
  expect(() => KeyRing.recover(t.db, join(t.dir, 'new2.key'), first)).toThrow(/does not match/);
});
