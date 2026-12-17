import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

let t: TestApp;
afterEach(() => t.close());

/** Real requests, because fetch does not allow a chosen Host header. */
async function send(method: string, path: string, headers: Record<string, string>, body?: object) {
  if (!t.app.server.listening) await t.app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = t.app.server.address() as AddressInfo;
  return new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', ...headers } },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
const wrong = (i: number) => ({ email: `u${i}@example.com`, password: 'wrong password' });

test('only known names for this computer are answered, so DNS tricks do not work', async () => {
  t = await testApp();
  for (const host of ['evil.example:3000', 'localhost.evil.example', '169.254.1.1']) {
    expect(await send('GET', '/api/health', { host })).toBe(403);
    expect(await send('POST', '/api/session', { host, origin: `http://${host}` }, wrong(1))).toBe(403);
  }
  for (const host of ['localhost:3000', '127.0.0.1:8080', 'LOCALHOST']) {
    expect(await send('GET', '/api/health', { host })).toBe(200);
  }
});

test('the public address is answered when it is configured', async () => {
  t = await testApp({ publicUrl: new URL('https://dbpilot.example.com') });
  expect(await send('GET', '/api/health', { host: 'dbpilot.example.com' })).toBe(200);
  expect(await send('GET', '/api/health', { host: 'other.example.com' })).toBe(403);
});

test('behind the proxy, one visitor cannot lock out another', async () => {
  t = await testApp({ publicUrl: new URL('https://dbpilot.example.com') });
  const from = (ip: string, i: number) =>
    send('POST', '/api/session', { host: 'dbpilot.example.com', 'x-forwarded-for': ip }, wrong(i));
  for (let i = 0; i < 20; i++) expect(await from(`1.2.3.${i}, 203.0.113.9`, i)).toBe(401);
  expect(await from('203.0.113.9', 99)).toBe(429);
  expect(await from('198.51.100.7', 99)).toBe(401);
  expect(t.audit.list({ limit: 1 })[0]?.ip).toBe('198.51.100.7');
});

test('without a proxy, a forwarded address is not believed', async () => {
  t = await testApp();
  for (let i = 0; i < 20; i++) await send('POST', '/api/session', { host: 'localhost', 'x-forwarded-for': `1.2.3.${i}` }, wrong(i));
  expect(await send('POST', '/api/session', { host: 'localhost', 'x-forwarded-for': '9.9.9.9' }, wrong(99))).toBe(429);
});
