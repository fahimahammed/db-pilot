import { expect, test } from 'vitest';
import { redact } from '../redact.ts';

test('redact hides every copy of each secret', () => {
  expect(redact('pw=abc123 again abc123', ['abc123'])).toBe('pw=[hidden] again [hidden]');
});
test('redact ignores empty secrets', () => expect(redact('hello', [''])).toBe('hello'));
test('redact hides the longest secret first', () => {
  expect(redact('abc123', ['abc', 'abc123'])).toBe('[hidden]');
});
test('redact hides encoded forms of a secret', () => {
  const secret = 'p@ss/w"d';
  const text = `mongodb://u:${encodeURIComponent(secret)}@h ${JSON.stringify({ secret })}`;
  expect(redact(text, [secret])).toBe('mongodb://u:[hidden]@h {"secret":"[hidden]"}');
});
