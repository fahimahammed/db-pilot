import type { Metrics } from './metrics.ts';

/** A member with more delay may not get a vote, and the database is not called highly available. */
export const MAX_LAG_SECONDS = 10;

export type MemberSituation = 'primary' | 'secondary' | 'copying' | 'away' | 'other' | 'unknown';
export interface SetMember {
  /** In the replica set. */
  id: number;
  name: string;
  host: string;
  votes: boolean;
  state: MemberSituation;
  /** How far it is behind the primary. `null` when nobody knows. */
  lagSeconds: number | null;
}
export interface MemberHealth extends SetMember {
  lastWriteAt: number | null;
  /** Why dbpilot cannot look at this server. */
  problem: string | null;
  metrics: Metrics | null;
}

export interface SetConfig {
  _id: string;
  version: number;
  members: { _id: number; host: string; votes?: number; priority?: number }[];
}
export interface SetStatus {
  term?: unknown;
  members: { _id: number; state: number; health: number; optimeDate?: Date; electionDate?: Date; self?: boolean }[];
}

const STATES: Record<number, MemberSituation> = { 0: 'copying', 1: 'primary', 2: 'secondary', 5: 'copying', 8: 'away' };
export const nameOfNumber = (number: number): string => `n${number}`;

export function describeSet(config: SetConfig, status: SetStatus): SetMember[] {
  const primary = status.members.find((m) => m.state === 1 && m.health === 1);
  return config.members.map(({ _id: id, host, votes }) => {
    const found = status.members.find((m) => m._id === id);
    const state = !found || found.health !== 1 ? 'away' : (STATES[found.state] ?? 'other');
    const known = (state === 'primary' || state === 'secondary') && primary?.optimeDate && found?.optimeDate;
    const lagSeconds = known ? Math.max(0, (primary.optimeDate!.getTime() - found!.optimeDate!.getTime()) / 1000) : null;
    return { id, name: nameOfNumber(id + 1), host, votes: votes !== 0, state, lagSeconds };
  });
}

const SITUATION: Record<MemberSituation, string> = {
  primary: 'is the primary', secondary: 'is a secondary', copying: 'still copies the data', away: 'does not answer',
  other: 'is not ready', unknown: 'is in an unknown state',
};

/** Why a member cannot be relied on, or null when it is fine. */
export function whyNotReady(m: SetMember): string | null {
  if (m.state === 'primary') return null;
  if (m.state !== 'secondary') return `${m.name} ${SITUATION[m.state]}`;
  if (m.lagSeconds === null) return `the delay of ${m.name} is not known`;
  return m.lagSeconds > MAX_LAG_SECONDS ? `${m.name} is ${Math.round(m.lagSeconds)} seconds behind` : null;
}

/** Why the members may not be changed now, apart from `leaving`. Null when every other voter is healthy. */
export function whyNotChange(members: readonly SetMember[], leaving?: number): string | null {
  if (!members.some((m) => m.state === 'primary')) return 'The database has no primary';
  const voters = members.filter((m) => m.votes && m.id !== leaving);
  if (voters.length === 0) return 'Without this server, the database would have no voting member';
  const reasons = voters.map(whyNotReady).filter((r) => r !== null);
  return reasons.length === 0 ? null : `Every other server must be healthy first: ${reasons.join(', ')}`;
}

/** Like `whyNotChange` for a server that leaves. It may be broken, unless it is the only one that votes until now. */
export function whyNotReplace(members: readonly SetMember[], leaving: number | undefined): string | null {
  return whyNotChange(members, members.some((m) => m.votes && m.id !== leaving) ? leaving : undefined);
}

/** With two votes, losing either server would stop writes. So of two members only one votes, unless both already do. */
export function wantedVoters(members: readonly { id: number; votes: boolean }[]): number[] {
  const ids = (list: readonly { id: number }[]) => list.map((m) => m.id).sort((a, b) => a - b);
  if (members.length !== 2) return ids(members);
  const voters = ids(members.filter((m) => m.votes));
  return voters.length > 0 ? voters : ids(members).slice(0, 1);
}

export interface Availability {
  level: 'high' | 'reduced' | 'copy' | 'single' | 'stopped' | 'unknown';
  problem: string | null;
}

export function availability(members: readonly MemberHealth[]): Availability {
  const problems = members.flatMap((m) => (m.problem === null ? [] : [members.length === 1 ? m.problem : `${m.name}: ${m.problem}`]));
  if (members.every((m) => m.state === 'unknown')) return { level: 'unknown', problem: problems[0] ?? null };
  const voters = members.filter((m) => m.votes);
  if (!members.some((m) => m.state === 'primary')) {
    if (members.length === 1) return { level: 'stopped', problem: 'The database has no primary, so it refuses writes' };
    const working = voters.filter((m) => m.state === 'secondary').length;
    const missing = voters.length - working;
    return {
      level: 'stopped',
      problem: working * 2 > voters.length
        ? 'The database has no primary at this moment, so it refuses writes. MongoDB is choosing a new one'
        : `${missing} of ${voters.length} voting servers do not work, so the database refuses writes. This is correct: without a ` +
          'majority, two copies could become different. Bring back one of the missing servers, and it repairs itself',
    };
  }
  const weak = members.filter((m) => whyNotReady(m) !== null);
  const problem = problems[0] ?? (weak.length > 0 ? `The database works, but ${weak.map(whyNotReady).join(', ')}` : null);
  if (members.length === 1) return { level: 'single', problem };
  if (members.length === 2) return { level: 'copy', problem };
  return weak.length === 0 && voters.length >= 3 && problem === null ? { level: 'high', problem: null } : { level: 'reduced', problem };
}

const isPrivate = (ip: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);

export interface PlacedServer {
  name: string;
  host: string;
  hostKey: string;
  location: string;
  /** Where the other members reach it. */
  address: string;
}

/** Two members on one machine are refused. Two in one place can fail together, so a person must accept that. */
export function placement(servers: readonly PlacedServer[]): { problem: string | null; warnings: string[] } {
  const warnings: string[] = [];
  for (const [i, a] of servers.entries()) {
    for (const b of servers.slice(i + 1)) {
      if (a.name === b.name) return { problem: `${a.name} is chosen twice. Each member needs its own server`, warnings: [] };
      const same = a.hostKey === b.hostKey ? 'SSH host key' : a.host === b.host || a.address === b.address ? 'address' : null;
      if (same) return { problem: `${a.name} and ${b.name} have the same ${same}, so they are one server or copies of one. Each member needs its own server`, warnings: [] };
      const place = a.location.trim().toLowerCase();
      if (place !== '' && place === b.location.trim().toLowerCase()) {
        warnings.push(`${a.name} and ${b.name} are both in ${a.location.trim()}. When that place fails, both stop.`);
      }
    }
  }
  const unknown = servers.filter((s) => s.location.trim() === '').map((s) => s.name);
  if (unknown.length > 0) warnings.push(`dbpilot does not know where ${unknown.join(' and ')} stand${unknown.length === 1 ? 's' : ''}. Servers in one place can fail together.`);
  const open = servers.filter((s) => !isPrivate(s.address)).map((s) => s.name);
  if (open.length > 0) warnings.push(`${open.join(' and ')} would talk to the other servers over a public address. It is encrypted, but a private network is safer and faster.`);
  return { problem: null, warnings };
}

