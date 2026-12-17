import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { ServerStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { hashPassword } from '../auth/password.ts';
import { PASSWORD, type TestApp, testApp } from '../testing.ts';

// Rights can end while a request is still running. Nothing may be saved after that.

let t: TestApp;
beforeEach(async () => { t = await testApp(); });
afterEach(() => t.close());

test('a request that is held open loses its rights with its user', async () => {
  const owner = t.user('owner');
  t.user('owner', 'second@example.com');
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = t.app.server.address() as AddressInfo;
  const body = JSON.stringify({ email: 'evil@example.com', role: 'owner' });
  const socket = connect(port, '127.0.0.1');
  let answer = '';
  socket.on('data', (d) => { answer += d; });
  socket.write(`POST /api/users HTTP/1.1\r\nHost: localhost:${port}\r\nCookie: dbpilot_session=${owner.cookie}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.slice(0, 5)}`);
  await sleep(100);
  t.access.removeUser(owner.id);
  socket.end(body.slice(5));
  await new Promise((done) => socket.once('close', done));
  expect(answer).toMatch(/^HTTP\/1\.1 401/);
  expect(t.access.findByEmail('evil@example.com')).toBeUndefined();
});

test('a request cannot be held open forever', () =>
  expect(t.app.server.requestTimeout).toBe(30_000));

test('a sign-in that started before a reset gives no session', async () => {
  const owner = t.user('owner');
  t.access.setPassword(owner.id, await hashPassword(PASSWORD));
  const login = t.call('POST', '/api/session', { body: { email: owner.email, password: PASSWORD } });
  await sleep(20);
  t.access.resetUser(owner.id);
  const response = await login;
  expect(response.status).toBe(401);
  expect(response.cookie).toBeUndefined();
  expect(t.db.prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0);
});

test.each(['reset', 'sign-out'])('a password change that started before a %s changes nothing', async (event) => {
  const owner = t.user('owner');
  t.access.setPassword(owner.id, await hashPassword(PASSWORD));
  const change = t.call('POST', '/api/me/password', {
    cookie: owner.cookie, body: { currentPassword: PASSWORD, newPassword: 'another long password' },
  });
  await sleep(20);
  if (event === 'reset') t.access.resetUser(owner.id);
  else t.access.endSession(owner.cookie);
  const before = t.access.getCredentials(owner.id).passwordHash;
  const response = await change;
  expect(response.status).toBe(401);
  expect(response.cookie).toBeUndefined();
  expect(t.access.getCredentials(owner.id).passwordHash).toBe(before);
});

test.each(['removed', 'made a viewer'])('a server is not saved when its owner is %s during the login', async (event) => {
  let during = () => {};
  const app = await testApp({
    ssh: {
      scanHostKey: async () => '',
      openSsh: async () => { during(); return { exec: async () => { throw new Error(); }, close() {}, forward: async () => { throw new Error('not expected'); } }; },
    },
  });
  const owner = app.user('owner');
  app.user('owner', 'second@example.com');
  during = () => event === 'removed' ? app.access.removeUser(owner.id) : app.access.setRole(owner.id, 'viewer');
  const response = await app.call('POST', '/api/servers', {
    token: owner.token,
    body: { name: 'db1', host: 'h', username: 'u', privateKey: 'k', hostKey: `SHA256:${'a'.repeat(43)}` },
  });
  expect(response.status).toBe(event === 'removed' ? 401 : 403);
  expect(new ServerStore(app.db).list()).toEqual([]);
  expect(app.audit.list({ limit: 10 }).filter((e) => e.result === 'ok')).toEqual([]);
  if (event === 'made a viewer') {
    expect(app.audit.list({ limit: 1 })[0]).toMatchObject({ action: 'POST /api/servers', result: 'refused' });
  }
  await app.close();
});
