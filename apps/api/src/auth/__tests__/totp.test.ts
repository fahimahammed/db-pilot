import { expect, test } from 'vitest';
import { matchTotp, newTotpSecret, otpauthUrl } from '../totp.ts';

// RFC 6238 appendix B, SHA-1 key "12345678901234567890", last 6 digits.
const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
test.each([
  [59, '287082'], [1111111109, '081804'], [1111111111, '050471'],
  [1234567890, '005924'], [2000000000, '279037'],
])('matches the RFC 6238 value at %i s', (seconds, code) =>
  expect(matchTotp(RFC, code, seconds * 1000, 0)).toBe(Math.floor(seconds / 30)));

const at = 1111111109_000;
test('accepts one step of clock difference, not two', () => {
  for (const shift of [-30_000, 30_000]) expect(matchTotp(RFC, '081804', at + shift, 0)).not.toBeNull();
  for (const shift of [-60_000, 60_000]) expect(matchTotp(RFC, '081804', at + shift, 0)).toBeNull();
});
test('a used step is refused', () => {
  const step = matchTotp(RFC, '081804', at, 0);
  expect(step).not.toBeNull();
  expect(matchTotp(RFC, '081804', at, step ?? 0)).toBeNull();
});
test.each(['', '81804', '0818040', 'abcdef', '081805'])('refuses "%s"', (code) =>
  expect(matchTotp(RFC, code, at, 0)).toBeNull());
test('new secrets are random base32 with 160 bits', () => {
  expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  expect(newTotpSecret()).not.toBe(newTotpSecret());
});
test('the address for authenticator apps is encoded', () =>
  expect(otpauthUrl('a+b@example.com', RFC)).toBe(
    `otpauth://totp/dbpilot:a%2Bb%40example.com?secret=${RFC}&issuer=dbpilot`));
