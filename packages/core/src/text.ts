/** Servers can put text in errors. Control characters could rewrite what the user sees. */
export function safeText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, 1000);
}
