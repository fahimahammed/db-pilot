import { expect, test } from 'vitest';
import { hashPassword, verifyPassword } from '../password.ts';

test('accepts only the right password', async () => {
  const hash = await hashPassword('correct horse battery');
  expect(hash).toMatch(/^scrypt\$65536\$8\$2\$/);
  expect(hash).not.toContain('correct');
  expect(await verifyPassword('correct horse battery', hash)).toBe(true);
  expect(await verifyPassword('correct horse batterx', hash)).toBe(false);
});

test('the same password never gives the same hash', async () => {
  expect(await hashPassword('correct horse')).not.toBe(await hashPassword('correct horse'));
});

test('the same letters typed on another keyboard still match', async () => {
  expect(await verifyPassword('café in the sun', await hashPassword('café in the sun'))).toBe(true);
});

test('an unknown user takes about as long as a wrong password', async () => {
  const hash = await hashPassword('correct horse battery');
  const time = async (stored: string | null) => {
    const start = performance.now();
    for (let i = 0; i < 3; i++) expect(await verifyPassword('wrong', stored)).toBe(false);
    return performance.now() - start;
  };
  await verifyPassword('warm up', null);
  const ratio = (await time(null)) / (await time(hash));
  expect(ratio).toBeGreaterThan(0.4);
  expect(ratio).toBeLessThan(2.5);
});
