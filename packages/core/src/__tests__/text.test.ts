import { expect, test } from 'vitest';
import { safeText } from '../text.ts';

test('safeText removes control characters and limits the length', () => {
  expect(safeText('a\u001b[2J\r\nb\u202ec')).toBe('a [2J b c');
  expect(safeText('x'.repeat(5000))).toHaveLength(1000);
});
