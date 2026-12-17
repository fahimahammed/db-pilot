import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { codeAt } from '../../auth/totp.ts';
import { PASSWORD, SETUP_CODE, type TestApp, testApp } from '../../testing.ts';

let t: TestApp;
beforeEach(async () => { t = await testApp(); });
afterEach(() => t.close());

const email = 'owner@example.com';
const MINUTE = 60_000;
const totp = (secret: string, steps = 0) => codeAt(secret, Math.floor(t.clock.now / 30_000) + steps);
const setup = (body = {}) =>
  t.call('POST', '/api/setup', { body: { setupCode: SETUP_CODE, email, password: PASSWORD, ...body } });
const login = (body = {}) =>
  t.call('POST', '/api/session', { body: { email, password: PASSWORD, ...body } });

/** Goes through the real setup and returns the 2FA secret, backup codes and session. */
async function ready() {
  const { cookie: pending } = await setup();
  const { body: enrolled } = await t.call('POST', '/api/2fa/enroll', { cookie: pending });
  const done = await t.call('POST', '/api/2fa/confirm', { cookie: pending, body: { code: totp(enrolled.secret) } });
  t.clock.now += MINUTE;
  return { secret: enrolled.secret as string, codes: done.body.backupCodes as string[], cookie: done.cookie, pending };
}

test('setup, 2FA, sign out and sign in again', async () => {
  const first = await setup();
  expect(first).toMatchObject({ status: 200, body: { next: 'enroll_2fa' } });
  expect((await t.call('GET', '/api/session', { cookie: first.cookie })).status).toBe(401);

  const enrolled = await t.call('POST', '/api/2fa/enroll', { cookie: first.cookie });
  expect(enrolled.body.otpauthUrl).toContain(enrolled.body.secret);
  const wrong = await t.call('POST', '/api/2fa/confirm', { cookie: first.cookie, body: { code: '000000' } });
  expect(wrong.status).toBe(401);
  const done = await t.call('POST', '/api/2fa/confirm', {
    cookie: first.cookie, body: { code: totp(enrolled.body.secret) },
  });
  expect(done.status).toBe(200);
  expect(done.body.backupCodes).toHaveLength(10);
  expect(done.cookie).not.toBe(first.cookie);
  expect(await t.call('GET', '/api/session', { cookie: done.cookie })).toMatchObject({
    status: 200, body: { email, role: 'owner' },
  });

  expect((await t.call('DELETE', '/api/session', { cookie: done.cookie })).status).toBe(204);
  expect((await t.call('GET', '/api/session', { cookie: done.cookie })).status).toBe(401);

  t.clock.now += MINUTE;
  const again = await login({ email: 'OWNER@example.com' });
  expect(again).toMatchObject({ status: 200, body: { next: 'verify_2fa' } });
  const full = await t.call('POST', '/api/session/2fa', {
    cookie: again.cookie, body: { code: totp(enrolled.body.secret) },
  });
  expect(full.status).toBe(204);
  expect((await t.call('GET', '/api/session', { cookie: full.cookie })).status).toBe(200);
  expect((await t.call('GET', '/api/session', { cookie: again.cookie })).status).toBe(401);
});

test('the session cookie is protected', async () => {
  const { set } = await setup();
  expect(set).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
  const secure = await testApp({ publicUrl: new URL('https://localhost') });
  const response = await secure.call('POST', '/api/setup', { body: { setupCode: SETUP_CODE, email, password: PASSWORD } });
  expect(response.set).toMatchObject({ secure: true });
  await secure.close();
});

test('setup needs the right code, and works only once', async () => {
  expect((await setup({ setupCode: 'wrong' })).status).toBe(401);
  expect(t.access.hasUsers()).toBe(false);
  expect((await setup()).status).toBe(200);
  expect((await setup({ email: 'other@example.com' })).status).toBe(409);
  expect(t.access.listUsers()).toHaveLength(1);
});

test('two setups at the same moment create one owner', async () => {
  const results = await Promise.all([setup(), setup({ email: 'other@example.com' })]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(t.access.listUsers()).toHaveLength(1);
});

test('setup codes cannot be guessed without limit', async () => {
  for (let i = 0; i < 20; i++) expect((await setup({ setupCode: `wrong${i}` })).status).toBe(401);
  expect((await setup()).status).toBe(429);
});

test('unknown users and wrong passwords get the same answer', async () => {
  await ready();
  const wrong = await login({ password: 'wrong password' });
  const unknown = await login({ email: 'nobody@example.com' });
  expect(wrong.status).toBe(401);
  expect(unknown).toMatchObject({ status: 401, body: wrong.body });
});

test('wrong passwords are limited per address, also in parallel', async () => {
  await ready();
  const attempts = await Promise.all(Array.from({ length: 12 }, () => login({ password: 'wrong password' })));
  expect(attempts.filter((a) => a.status === 401)).toHaveLength(5);
  expect(attempts.filter((a) => a.status === 429)).toHaveLength(7);
  expect((await login()).status).toBe(429);
  const elsewhere = await t.app.inject({
    method: 'POST', url: '/api/session', remoteAddress: '10.9.9.9', payload: { email, password: PASSWORD },
  });
  expect(elsewhere.statusCode).toBe(200);
  t.clock.now += 15 * MINUTE + 1;
  expect((await login()).status).toBe(200);
});

test('trying many emails from one address is limited', async () => {
  const statuses = [];
  for (let i = 0; i < 21; i++) statuses.push((await login({ email: `u${i}@example.com` })).status);
  expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
  expect(statuses[20]).toBe(429);
});

test('successful sign-ins do not use up the limit', async () => {
  await ready();
  for (let i = 0; i < 21; i++) expect((await login()).status).toBe(200);
});

test('2FA codes are limited for each user, over all sessions', async () => {
  const { secret } = await ready();
  for (let i = 0; i < 10; i++) {
    const { cookie } = await login();
    expect((await t.call('POST', '/api/session/2fa', { cookie, body: { code: '000000' } })).status).toBe(401);
  }
  const { cookie } = await login();
  expect((await t.call('POST', '/api/session/2fa', { cookie, body: { code: totp(secret) } })).status).toBe(429);
});

test('a 2FA code works once', async () => {
  const { secret } = await ready();
  const [a, b] = [await login(), await login()];
  const code = totp(secret);
  const results = await Promise.all(
    [a, b].map(({ cookie }) => t.call('POST', '/api/session/2fa', { cookie, body: { code } })));
  expect(results.map((r) => r.status).sort()).toEqual([204, 401]);
});

test('a backup code replaces the authenticator once', async () => {
  const { codes } = await ready();
  for (const status of [204, 401]) {
    const { cookie } = await login();
    expect((await t.call('POST', '/api/session/2fa', { cookie, body: { code: codes[0] ?? '' } })).status).toBe(status);
  }
});

test('2FA cannot be set up again with only a password', async () => {
  await ready();
  const { cookie } = await login();
  expect((await t.call('POST', '/api/2fa/enroll', { cookie })).status).toBe(409);
  expect((await t.call('POST', '/api/2fa/confirm', { cookie, body: { code: '000000' } })).status).toBe(409);
});

test('sessions end after their time', async () => {
  const { cookie } = await ready();
  t.clock.now += 12 * 60 * MINUTE;
  expect((await t.call('GET', '/api/session', { cookie })).status).toBe(401);
  const pending = await login();
  t.clock.now += 10 * MINUTE;
  expect((await t.call('POST', '/api/session/2fa', { cookie: pending.cookie, body: { code: '1' } })).status).toBe(401);
});

test('an invited user sets a password and 2FA', async () => {
  const { id } = t.access.createUser({ email: 'new@example.com', role: 'viewer' });
  const code = t.access.createInvite(id, t.clock.now, MINUTE);
  const bad = await t.call('POST', '/api/invites/accept', { body: { code: 'wrong', password: PASSWORD } });
  expect(bad.status).toBe(401);
  const accepted = await t.call('POST', '/api/invites/accept', { body: { code, password: PASSWORD } });
  expect(accepted).toMatchObject({ status: 200, body: { next: 'enroll_2fa' } });
  expect((await t.call('POST', '/api/2fa/enroll', { cookie: accepted.cookie })).status).toBe(200);
  expect((await t.call('POST', '/api/invites/accept', { body: { code, password: PASSWORD } })).status).toBe(401);
});

test('a changed password ends every other session', async () => {
  const { cookie } = await ready();
  const change = (currentPassword: string, c = cookie) =>
    t.call('POST', '/api/me/password', { cookie: c, body: { currentPassword, newPassword: 'another long password' } });
  expect((await change('wrong password')).status).toBe(401);
  const changed = await change(PASSWORD);
  expect(changed.status).toBe(204);
  expect((await t.call('GET', '/api/session', { cookie })).status).toBe(401);
  expect((await t.call('GET', '/api/session', { cookie: changed.cookie })).status).toBe(200);
  expect((await login()).status).toBe(401);
  expect((await login({ password: 'another long password' })).status).toBe(200);
});

test.each(['http://evil.example', 'null', 'http://localhost:9999'])('a request from the page %s is refused', async (origin) => {
  const { cookie } = await ready();
  const headers = { origin, host: 'localhost:3000' };
  expect((await t.call('DELETE', '/api/session', { cookie, headers })).status).toBe(403);
  expect((await t.call('POST', '/api/session', { headers, body: { email, password: PASSWORD } })).status).toBe(403);
  expect((await t.call('GET', '/api/session', { cookie })).status).toBe(200);
});

test('a request from our own page is accepted', async () => {
  const { cookie } = await ready();
  const headers = { origin: 'http://localhost:3000', host: 'localhost:3000' };
  expect((await t.call('DELETE', '/api/session', { cookie, headers })).status).toBe(204);
});

test('only JSON bodies are read', async () => {
  const response = await t.app.inject({
    method: 'POST', url: '/api/session', headers: { 'content-type': 'text/plain' },
    payload: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(response.statusCode).toBe(415);
});

test.each([
  ['short password', { password: 'hunter2!' }],
  ['bad email', { email: 'hunter2!' }],
  ['unknown field', { extra: 'hunter2!' }],
  ['unknown field name', { 'hunter2!': 1 }],
])('bad input is explained but never repeated: %s', async (_name, change) => {
  const response = await setup(change);
  expect(response.status).toBe(400);
  expect(response.text).not.toContain('hunter2!');
});

test('broken JSON is never repeated', async () => {
  const response = await t.app.inject({
    method: 'POST', url: '/api/session', headers: { 'content-type': 'application/json' },
    payload: '{"password": hunter2!}',
  });
  expect(response.statusCode).toBe(400);
  expect(response.body).not.toContain('hunter2!');
  expect(t.logs.join('')).not.toContain('hunter2!');
});

test('sign-ins are recorded', async () => {
  await ready();
  await login();
  await login({ password: 'wrong password' });
  await login({ email: 'my-password@example.com' });
  const events = t.audit.list({ limit: 20 }).map((e) => `${e.actor} ${e.action} ${e.result}`);
  expect(events).toEqual([
    'unknown session.create refused',
    `${email} session.create refused`,
    `${email} session.password ok`,
    `${email} 2fa.confirm ok`,
    `${email} setup ok`,
  ]);
});

test('no secret reaches the logs, the audit log or the database', async () => {
  const { secret, codes, cookie, pending } = await ready();
  const second = await login();
  const code = totp(secret);
  const full = await t.call('POST', '/api/session/2fa', { cookie: second.cookie, body: { code } });
  const places = [
    t.logs.join(''),
    JSON.stringify(t.audit.list({ limit: 100 })),
    ...readdirSync(t.dataDir).map((f) => readFileSync(join(t.dataDir, f), 'latin1')),
  ];
  expect(t.logs.length).toBeGreaterThan(5);
  const secrets = [PASSWORD, SETUP_CODE, secret, ...codes, cookie, pending, second.cookie, full.cookie];
  for (const s of secrets) {
    expect(s).toBeTruthy();
    for (const place of places) expect(place.includes(s ?? '')).toBe(false);
  }
});

test('a reset also clears the 2FA limit', async () => {
  const { secret: _old } = await ready();
  for (let i = 0; i < 10; i++) {
    const { cookie } = await login();
    await t.call('POST', '/api/session/2fa', { cookie, body: { code: '000000' } });
  }
  const { id } = t.access.listUsers()[0] ?? { id: '' };
  t.access.resetUser(id);
  const code = t.access.createInvite(id, t.clock.now, MINUTE);
  const { cookie } = await t.call('POST', '/api/invites/accept', { body: { code, password: PASSWORD } });
  const { body } = await t.call('POST', '/api/2fa/enroll', { cookie });
  expect((await t.call('POST', '/api/2fa/confirm', { cookie, body: { code: totp(body.secret) } })).status).toBe(200);
});
