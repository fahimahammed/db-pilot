import { SqliteOperationStore } from '@dbpilot/store';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PASSWORD, SETUP_CODE, type TestApp, testApp } from '../../testing.ts';

let t: TestApp;
let store: SqliteOperationStore;
let token: string;
beforeEach(async () => {
  t = await testApp();
  store = new SqliteOperationStore(t.db);
  token = t.user('viewer').token;
});
afterEach(() => t.close());
const create = (id: string) =>
  store.create({ id, clusterId: `c-${id}`, type: 'cluster.create', requestedBy: 'o@example.com', stepKeys: ['a', 'b'] });

test('operations are listed newest first, with their steps', async () => {
  create('1'); create('2');
  store.setStatus('2', 'running');
  store.setStep('2', 'a', 'done');
  const { body } = await t.call('GET', '/api/operations', { token });
  expect(body.operations.map((o: { id: string }) => o.id)).toEqual(['2', '1']);
  expect(body.operations[0]).toMatchObject({
    type: 'cluster.create', status: 'running', requestedBy: 'o@example.com', error: null,
    steps: [{ key: 'a', status: 'done' }, { key: 'b', status: 'pending' }],
  });
  expect(Date.parse(body.operations[0].createdAt)).toBeGreaterThan(0);
});

test('at most 50 operations are listed', async () => {
  for (let i = 0; i < 55; i++) create(String(i));
  const { body } = await t.call('GET', '/api/operations', { token });
  expect(body.operations).toHaveLength(50);
  expect(body.operations[0].id).toBe('54');
});

test('one operation, or 404', async () => {
  create('1');
  store.setStatus('1', 'running');
  store.setStatus('1', 'failed', 'Step a: no space');
  expect((await t.call('GET', '/api/operations/1', { token })).body).toMatchObject({ id: '1', status: 'failed', error: 'Step a: no space' });
  const missing = await t.call('GET', '/api/operations/nope', { token });
  expect(missing.status).toBe(404);
  expect(missing.body.error).toBe('not_found');
});

const state = async (cookie?: string) => (await t.call('GET', '/api/state', { cookie })).body;

test('the state follows setup and sign-in', async () => {
  const fresh = await testApp();
  const at = async (cookie?: string) => (await fresh.call('GET', '/api/state', { cookie })).body;
  expect(await at()).toEqual({ step: 'setup', user: null, hasRecoveryKey: null });
  const { cookie } = await fresh.call('POST', '/api/setup', { body: { setupCode: SETUP_CODE, email: 'o@example.com', password: PASSWORD } });
  expect(await at(cookie)).toEqual({ step: 'enroll_2fa', user: { email: 'o@example.com', role: 'owner' }, hasRecoveryKey: null });
  expect(await at()).toEqual({ step: 'signed_out', user: null, hasRecoveryKey: null });
  await fresh.close();
});

test('the state of signed-in users', async () => {
  const owner = t.user('owner');
  const signedIn = { step: 'signed_in', user: { email: 'owner@example.com', role: 'owner' } };
  expect(await state(owner.cookie)).toEqual({ ...signedIn, hasRecoveryKey: false });
  t.keys.createRecoveryKey();
  expect(await state(owner.cookie)).toEqual({ ...signedIn, hasRecoveryKey: true });
  const operator = t.user('operator');
  expect(await state(operator.cookie)).toMatchObject({ step: 'signed_in', hasRecoveryKey: null });
  const pending = t.access.createSession(operator.id, 'pending', t.clock.now, 60_000);
  expect((await state(pending)).step).toBe('verify_2fa');
  t.clock.now += 61_000;
  expect((await state(pending)).step).toBe('signed_out');
  t.access.removeUser(operator.id);
  expect((await state(operator.cookie)).step).toBe('signed_out');
});
