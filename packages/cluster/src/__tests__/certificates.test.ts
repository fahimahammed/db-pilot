import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer } from 'node:tls';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createAuthority, issueMemberCertificate } from '../certificates.ts';

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 16, 12);
const ca = createAuthority('cluster-1', now);
const member = issueMemberCertificate(
  ca, { clusterId: 'cluster-1', ips: ['127.0.0.1', '10.0.0.5'], hostname: 'n1.shop.db.example.com' }, now,
);
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbpilot-ca-'));
  writeFileSync(join(dir, 'ca.pem'), ca.certificate);
  writeFileSync(join(dir, 'member.pem'), member.certificate);
});
afterAll(() => rmSync(dir, { recursive: true }));

test('the CA signs itself and the member', () => {
  const root = new X509Certificate(ca.certificate);
  const leaf = new X509Certificate(member.certificate);
  expect(root.ca).toBe(true);
  expect(root.verify(root.publicKey)).toBe(true);
  expect(leaf.ca).toBe(false);
  expect(leaf.checkIssued(root)).toBe(true);
  expect(leaf.verify(root.publicKey)).toBe(true);
  expect(leaf.serialNumber).not.toBe(root.serialNumber);
});

test('the member has every name, and can be server and client', () => {
  const leaf = new X509Certificate(member.certificate);
  expect(leaf.checkIP('10.0.0.5')).toBe('10.0.0.5');
  expect(leaf.checkIP('127.0.0.1')).toBe('127.0.0.1');
  expect(leaf.checkIP('10.0.0.6')).toBeUndefined();
  expect(leaf.checkHost('n1.shop.db.example.com')).toBe('n1.shop.db.example.com');
  expect(leaf.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2']);
  // MongoDB treats certificates with the same O and OU as members of one cluster.
  expect(leaf.subject.split('\n')).toEqual(['O=dbpilot', 'OU=cluster-1', 'CN=n1.shop.db.example.com']);
});

test('it starts a little earlier, because clocks differ, and ends after one year', () => {
  expect(member.expiresAt).toBe(now + 365 * DAY);
  expect(Date.parse(new X509Certificate(member.certificate).validTo)).toBe(member.expiresAt);
  expect(Date.parse(new X509Certificate(member.certificate).validFrom)).toBe(now - 3_600_000);
  expect(Date.parse(new X509Certificate(ca.certificate).validTo)).toBeGreaterThan(now + 3640 * DAY);
});

test('a date after 2049 is written correctly', () => {
  const late = createAuthority('x', Date.UTC(2045, 0, 1));
  expect(new Date(new X509Certificate(late.certificate).validTo).getUTCFullYear()).toBe(2054);
});

test('OpenSSL accepts the chain', () => {
  const answer = execFileSync('openssl', [
    'verify', '-attime', String(now / 1000), '-purpose', 'sslserver', '-x509_strict',
    '-CAfile', join(dir, 'ca.pem'), join(dir, 'member.pem'),
  ], { encoding: 'utf8' });
  expect(answer).toContain('OK');
});

test('it works for a real TLS connection, and another CA is refused', async () => {
  const today = Date.now();
  const authority = createAuthority('c', today);
  const pair = issueMemberCertificate(authority, { clusterId: 'c', ips: ['127.0.0.1'], hostname: null }, today);
  const server = createServer({ cert: pair.certificate, key: pair.privateKey }, (s) => s.end('hello'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  const talk = (trusted: string) => new Promise<string>((done) => {
    const socket = connect({ host: '127.0.0.1', port, ca: trusted });
    socket.on('data', (data) => done(String(data)));
    socket.on('error', (error) => done(error.message));
  });
  expect(await talk(authority.certificate)).toBe('hello');
  expect(await talk(createAuthority('c', today).certificate)).not.toBe('hello');
  server.close();
});
