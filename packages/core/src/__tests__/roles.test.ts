import { expect, test } from 'vitest';
import { lowerRole } from '../roles.ts';

test.each([
  ['owner', 'viewer', 'viewer'], ['viewer', 'owner', 'viewer'],
  ['owner', 'operator', 'operator'], ['operator', 'viewer', 'viewer'], ['owner', 'owner', 'owner'],
] as const)('the lower of %s and %s is %s', (a, b, lower) => expect(lowerRole(a, b)).toBe(lower));
