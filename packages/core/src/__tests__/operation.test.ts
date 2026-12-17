import { expect, test } from 'vitest';
import { canTransition } from '../operation.ts';

test.each([
  ['planned', 'running'], ['planned', 'cancelled'],
  ['running', 'succeeded'], ['running', 'failed'], ['running', 'unknown'],
  ['unknown', 'running'], ['unknown', 'needs_operator'],
  ['failed', 'running'], ['needs_operator', 'running'],
] as const)('allows %s -> %s', (from, to) => expect(canTransition(from, to)).toBe(true));

test.each([
  ['succeeded', 'running'], ['cancelled', 'running'],
  ['unknown', 'succeeded'], ['planned', 'succeeded'],
] as const)('refuses %s -> %s', (from, to) => expect(canTransition(from, to)).toBe(false));
