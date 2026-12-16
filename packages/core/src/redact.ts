export function redact(text: string, secrets: readonly string[]): string {
  const longestFirst = secrets.filter((s) => s !== '').sort((a, b) => b.length - a.length);
  if (longestFirst.length === 0) return text;
  return text.replace(new RegExp(longestFirst.map(RegExp.escape).join('|'), 'g'), '[hidden]');
}
