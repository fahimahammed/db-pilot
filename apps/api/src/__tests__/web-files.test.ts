import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';
import { loadWebFiles } from '../web-files.ts';

let dir: string;
let t: TestApp;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<title>dbpilot</title>');
  writeFileSync(join(dir, 'assets', 'index-a1b2.js'), 'let a;');
  writeFileSync(join(dir, 'assets', 'index-a1b2.css'), 'a{}');
  mkdirSync(join(dir, 'brand'));
  writeFileSync(join(dir, 'brand', 'favicon.svg'), '<svg/>');
  writeFileSync(join(dir, 'brand', 'apple-touch-icon.png'), 'png');
  writeFileSync(join(dir, 'brand', 'notes.txt'), 'not served');
  t = await testApp({ web: loadWebFiles(dir) });
});
afterEach(async () => {
  await t.close();
  rmSync(dir, { recursive: true, force: true });
});
const get = (url: string, headers = {}) => t.app.inject({ method: 'GET', url, headers });

test.each(['/', '/servers', '/operations/abc', '/?x=1'])('%s gives the page', async (url) => {
  const response = await get(url);
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toBe('<title>dbpilot</title>');
});

test.each([
  ['js', 'text/javascript; charset=utf-8', 'let a;'],
  ['css', 'text/css; charset=utf-8', 'a{}'],
])('a %s file is kept by the browser', async (ext, type, body) => {
  const response = await get(`/assets/index-a1b2.${ext}`);
  expect(response.headers['content-type']).toBe(type);
  expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  expect(response.body).toBe(body);
});

test.each([
  ['/brand/favicon.svg', 'image/svg+xml', '<svg/>'],
  ['/brand/apple-touch-icon.png', 'image/png', 'png'],
])('the logo file %s is served, and checked again daily', async (url, type, body) => {
  const response = await get(url);
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe(type);
  expect(response.headers['cache-control']).toBe('public, max-age=86400');
  expect(response.body).toBe(body);
});

test.each(['/api', '/api/nope', '/assets/nope.js', '/assets/nope', '/brand/notes.txt', '/brand/nope.svg', '/brand', '/../package.json', '/index.html', '/%2e%2e%2fpackage.json'])(
  '%s is not found', async (url) => {
    const response = await get(url);
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe('not_found');
  });

test('only a read gives the page', async () => {
  expect((await t.app.inject({ method: 'POST', url: '/servers' })).statusCode).toBe(404);
});

test('the page is not given to another website name', async () => {
  for (const url of ['/', '/assets/index-a1b2.js']) {
    expect((await get(url, { host: 'evil.example' })).statusCode).toBe(403);
  }
});

test.each(['/', '/assets/index-a1b2.js', '/api/health', '/api/nope'])('%s has security headers', async (url) => {
  const { headers } = await get(url);
  const policy = String(headers['content-security-policy']);
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).not.toContain('unsafe');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
});

test('without a build there is no page, and the API works', async () => {
  expect(loadWebFiles(join(dir, 'nope'))).toBeNull();
  const app = await testApp({ web: null });
  expect((await app.app.inject('/')).statusCode).toBe(404);
  expect((await app.app.inject('/api/health')).statusCode).toBe(200);
  await app.close();
});
