/**
 * MongoDB versions that passed dbpilot's tests, oldest first. The helper on the servers has the same list.
 * Tests may add a version for a moment.
 */
export const MONGODB_VERSIONS: string[] = ['8.0.40-17'];

export const newestVersion = (): string => MONGODB_VERSIONS.at(-1) ?? '';

/** "8.0" for "8.0.40-17". Only a patch of the same major version is an update. */
export const majorOf = (version: string): string => version.split('.').slice(0, 2).join('.');

/** Compares versions such as 8.0.40-17 number by number. */
export function olderThan(a: string, b: string): boolean {
  const split = (v: string) => v.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? 0) < (y[i] ?? 0);
  return x.length < y.length;
}

/** The newest tested patch for a database, or null when it already runs it. */
export function updateFor(current: string): string | null {
  const newer = MONGODB_VERSIONS.filter((v) => majorOf(v) === majorOf(current) && olderThan(current, v));
  return newer.at(-1) ?? null;
}
