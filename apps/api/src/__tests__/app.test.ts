import { afterEach, beforeEach, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
beforeEach(async () => { t = await testApp(); });
afterEach(() => t.close());

test('health needs no sign-in', async () =>
  expect(await t.call('GET', '/api/health')).toMatchObject({ status: 200, body: { ok: true, version: 'dev' } }));

test('a route without an access rule cannot be added', async () => {
  const { buildApp } = await import('../app.ts');
  const app = buildApp({
    db: t.db, keys: t.keys, setupCode: null, publicUrl: null, web: null, now: Date.now, logger: false,
    ssh: { scanHostKey: async () => '', openSsh: async () => { throw new Error(); } },
    cluster: {
      connectMongo: async () => { throw new Error(); }, helperFile: () => undefined, importsDir: '', resolve: async () => [], fetch,
    },
    extraRoutes: (a) => { a.get('/api/forgotten', async () => 'x'); },
  });
  await expect(app).rejects.toThrow(/\/api\/forgotten.*access/);
});

test('an unexpected error shows no details', async () => {
  const broken = await testApp({
    extraRoutes: (a) => {
      a.get('/api/broken', { config: { access: 'public' } }, async () => { throw new Error('inner detail'); });
    },
  });
  const response = await broken.call('GET', '/api/broken');
  expect(response.status).toBe(500);
  expect(response.text).not.toContain('inner detail');
  expect(broken.logs.join('')).toContain('inner detail');
  await broken.close();
});

test('unknown addresses are 404, and nothing is cached', async () => {
  const response = await t.call('GET', '/api/nope');
  expect(response.status).toBe(404);
  expect(response.headers['cache-control']).toBe('no-store');
});

test('a wrong or expired token is refused', async () => {
  const { token } = t.user('viewer');
  expect((await t.call('GET', '/api/session', { token })).body).toMatchObject({ role: 'viewer' });
  expect((await t.call('GET', '/api/session', { token: `${token}x` })).status).toBe(401);
  t.clock.now += 3_600_000;
  expect((await t.call('GET', '/api/session', { token })).status).toBe(401);
});
