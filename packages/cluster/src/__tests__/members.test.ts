import { describe, expect, test } from 'vitest';
import { availability, describeSet, type MemberHealth, placement, type SetMember, wantedVoters, whyNotChange } from '../members.ts';

const member = (id: number, changes: Partial<SetMember> = {}): SetMember =>
  ({ id, name: `n${id + 1}`, host: `10.0.0.${id}:27017`, votes: true, state: id === 0 ? 'primary' : 'secondary', lagSeconds: 0, ...changes });
const three = (changes: Partial<SetMember> = {}) => [member(0), member(1), member(2, changes)];

describe('what the replica set says', () => {
  const config = { _id: 'shop', version: 3, members: [{ _id: 0, host: 'a:27017' }, { _id: 1, host: 'b:27017', votes: 1 }, { _id: 3, host: 'c:27017', votes: 0, priority: 0 }] };
  const at = (seconds: number) => new Date(seconds * 1000);
  test('is put together from its configuration and its status', () => {
    const status = { members: [
      { _id: 0, state: 1, health: 1, optimeDate: at(100) }, { _id: 1, state: 2, health: 1, optimeDate: at(97) },
      { _id: 3, state: 5, health: 1, optimeDate: at(0) },
    ] };
    expect(describeSet(config, status)).toEqual([
      { id: 0, name: 'n1', host: 'a:27017', votes: true, state: 'primary', lagSeconds: 0 },
      { id: 1, name: 'n2', host: 'b:27017', votes: true, state: 'secondary', lagSeconds: 3 },
      { id: 3, name: 'n4', host: 'c:27017', votes: false, state: 'copying', lagSeconds: null },
    ]);
  });
  test('a member that does not answer, or whose delay nobody can know', () => {
    const states = describeSet(config, { members: [{ _id: 0, state: 2, health: 1, optimeDate: at(5) }, { _id: 1, state: 8, health: 0, optimeDate: at(0) }] });
    expect(states.map((m) => [m.state, m.lagSeconds])).toEqual([['secondary', null], ['away', null], ['away', null]]);
  });
});

describe('a change of the members', () => {
  test('needs every voter healthy and nearly up to date', () => {
    expect(whyNotChange(three())).toBeNull();
    expect(whyNotChange(three({ state: 'away', lagSeconds: null }))).toMatch(/n3/);
    expect(whyNotChange(three({ lagSeconds: 11 }))).toMatch(/n3.*11 seconds/);
    expect(whyNotChange(three({ lagSeconds: null }))).toMatch(/n3.*not known/);
    expect(whyNotChange([member(0, { state: 'secondary' }), member(1)])).toMatch(/no primary/);
  });
  test('a member without a vote does not stop it', () => {
    expect(whyNotChange(three({ votes: false, state: 'copying', lagSeconds: null }))).toBeNull();
  });
  test('can take away the broken member, but not the last voter', () => {
    expect(whyNotChange(three({ state: 'away', lagSeconds: null }), 2)).toBeNull();
    expect(whyNotChange([member(0), member(1, { state: 'away' }), member(2)], 2)).toMatch(/n2/);
    expect(whyNotChange([member(0), member(1, { votes: false })], 0)).toMatch(/no voting/);
  });
});

test('one votes, two keep one vote, three all vote', () => {
  const one = { id: 0, votes: true };
  expect(wantedVoters([one])).toEqual([0]);
  expect(wantedVoters([one, { id: 1, votes: false }])).toEqual([0]);
  expect(wantedVoters([one, { id: 1, votes: false }, { id: 2, votes: false }])).toEqual([0, 1, 2]);
  // After a move to other servers, nobody of the old ones is left.
  expect(wantedVoters([{ id: 4, votes: false }, { id: 3, votes: false }])).toEqual([3]);
  expect(wantedVoters([one, { id: 1, votes: true }])).toEqual([0, 1]);
});

describe('highly available', () => {
  const health = (id: number, changes: Partial<MemberHealth> = {}): MemberHealth => ({ ...member(id), lastWriteAt: 1, problem: null, metrics: null, ...changes });
  const set = (changes: Partial<MemberHealth> = {}) => [health(0), health(1), health(2, changes)];
  test('only three healthy voters are', () => {
    expect(availability(set())).toMatchObject({ level: 'high', problem: null });
    for (const few of [set().slice(0, 1), set().slice(0, 2)]) expect(availability(few).level).not.toBe('high');
    for (const change of [{ votes: false }, { state: 'away' as const }, { lagSeconds: null }, { lagSeconds: 60 }, { state: 'unknown' as const }]) {
      expect(availability(set(change)).level).not.toBe('high');
    }
  });
  test('says what is wrong', () => {
    expect(availability(set({ state: 'away', lagSeconds: null }))).toMatchObject({ level: 'reduced', problem: expect.stringContaining('n3') });
    const lost = [health(0, { state: 'secondary' }), health(1, { state: 'away' }), health(2, { state: 'away' })];
    expect(availability(lost)).toMatchObject({ level: 'stopped', problem: expect.stringMatching(/2 of 3.*refuses writes/) });
    expect(availability([health(0, { state: 'unknown' })])).toMatchObject({ level: 'unknown' });
    expect(availability([health(0)])).toMatchObject({ level: 'single', problem: null });
    expect(availability([health(0), health(1, { votes: false })])).toMatchObject({ level: 'copy', problem: null });
  });
});

describe('placement', () => {
  const server = (name: string, changes = {}) => ({ name, host: `${name}.test`, hostKey: `key-${name}`, location: name, address: `10.0.0.${name.charCodeAt(0)}`, ...changes });
  test('different places are fine', () => expect(placement([server('a'), server('b')])).toEqual({ problem: null, warnings: [] }));
  test('one server twice is refused, also under two names', () => {
    expect(placement([server('a'), server('a')]).problem).toMatch(/twice/);
    expect(placement([server('a'), server('b', { hostKey: 'key-a' })]).problem).toMatch(/a and b.*same SSH host key/);
    expect(placement([server('a'), server('b', { host: 'a.test' })]).problem).toMatch(/same address/);
  });
  test('the same or an unknown place, and a public address, are warnings', () => {
    expect(placement([server('a', { location: 'fra1' }), server('b', { location: 'FRA1 ' })]).warnings).toEqual([expect.stringMatching(/a and b.*fra1/)]);
    expect(placement([server('a', { location: '' }), server('b')]).warnings).toEqual([expect.stringMatching(/where a/)]);
    expect(placement([server('a', { address: '203.0.113.5' }), server('b')]).warnings).toEqual([expect.stringMatching(/private/)]);
  });
});
