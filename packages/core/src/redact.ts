/** Hides each secret, also where it is URL-encoded or inside JSON. */
export function redact(text: string, secrets: readonly string[]): string {
  const forms = secrets.flatMap((s) => [
    s,
    encodeURIComponent(s.toWellFormed()),
    JSON.stringify(s).slice(1, -1),
  ]);
  const longestFirst = forms.filter((s) => s !== '').sort((a, b) => b.length - a.length);
  if (longestFirst.length === 0) return text;
  return text.replace(new RegExp(longestFirst.map(RegExp.escape).join('|'), 'g'), '[hidden]');
}
