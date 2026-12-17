import { beforeEach, expect, test } from 'vitest';
import { ClusterBusyError, ConnectionLostError, type OperationStatus, type StepStatus } from '../operation.ts';
import { runOperation, type Step } from '../runner.ts';
import { MemoryOperationStore } from '../testing.ts';

type Check = Awaited<ReturnType<Step['check']>>;
interface FakeStep extends Step {
  runs: number;
}

let store: MemoryOperationStore;
let order: string[];
beforeEach(() => {
  store = new MemoryOperationStore();
  order = [];
});

/** Each entry in `checks` is returned in turn. An Error is thrown instead. */
function fakeStep(
  key: string,
  { run, checks = ['done'] }: { run?: () => void; checks?: (Check | Error)[] } = {},
): FakeStep {
  const answers = [...checks];
  return {
    key,
    runs: 0,
    async run() {
      this.runs++;
      order.push(key);
      run?.();
    },
    async check() {
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`unexpected check of ${key}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const PATHS: Partial<Record<OperationStatus, OperationStatus[]>> = {
  unknown: ['running', 'unknown'],
  failed: ['running', 'failed'],
  needs_operator: ['running', 'unknown', 'needs_operator'],
};
function stored(status: OperationStatus, steps: Record<string, StepStatus>): void {
  store.create({ id: '1', clusterId: 'c1', type: 't', requestedBy: 'me', stepKeys: Object.keys(steps) });
  for (const to of PATHS[status] ?? []) {
    store.setStatus('1', to);
    if (to !== 'running') continue;
    for (const [key, value] of Object.entries(steps)) store.setStep('1', key, value);
  }
}
const go = (steps: Step[], secrets: string[] = []) => runOperation(store, '1', steps, secrets);
const stepStatuses = () => store.get('1').steps.map((s) => s.status);

test('runs steps in order and verifies each', async () => {
  stored('planned', { a: 'pending', b: 'pending' });
  expect(await go([fakeStep('a'), fakeStep('b')])).toBe('succeeded');
  expect(order).toEqual(['a', 'b']);
  expect(stepStatuses()).toEqual(['done', 'done']);
  expect(store.get('1').status).toBe('succeeded');
});

test('saves the step as running before it runs', async () => {
  stored('planned', { a: 'pending' });
  let during: StepStatus[] = [];
  await go([fakeStep('a', { run: () => { during = stepStatuses(); } })]);
  expect(during).toEqual(['running']);
});

test('fails when a step ran but did not work', async () => {
  stored('planned', { a: 'pending', b: 'pending' });
  const b = fakeStep('b');
  expect(await go([fakeStep('a', { checks: ['not_done'] }), b])).toBe('failed');
  expect(store.get('1').error).toContain('a');
  expect(stepStatuses()).toEqual(['failed', 'pending']);
  expect(b.runs).toBe(0);
});

test('unsure after a run needs an operator', async () => {
  stored('planned', { a: 'pending', b: 'pending' });
  const b = fakeStep('b');
  expect(await go([fakeStep('a', { checks: ['unsure'] }), b])).toBe('needs_operator');
  expect(stepStatuses()).toEqual(['running', 'pending']);
  expect(b.runs).toBe(0);
});

test('lost connection becomes unknown', async () => {
  stored('planned', { a: 'pending', b: 'pending' });
  const a = fakeStep('a', { run: () => { throw new ConnectionLostError('gone'); } });
  const b = fakeStep('b');
  expect(await go([a, b])).toBe('unknown');
  expect(stepStatuses()).toEqual(['running', 'pending']);
  expect(b.runs).toBe(0);
});

test('connection lost during the check after a run becomes unknown', async () => {
  stored('planned', { a: 'pending' });
  expect(await go([fakeStep('a', { checks: [new ConnectionLostError('gone')] })])).toBe('unknown');
  expect(stepStatuses()).toEqual(['running']);
});

test('resume skips a step that really finished', async () => {
  stored('unknown', { a: 'running' });
  const a = fakeStep('a', { checks: ['done'] });
  expect(await go([a])).toBe('succeeded');
  expect(a.runs).toBe(0);
});

test('resume repeats a step that did not finish', async () => {
  stored('unknown', { a: 'running' });
  const a = fakeStep('a', { checks: ['not_done', 'done'] });
  expect(await go([a])).toBe('succeeded');
  expect(a.runs).toBe(1);
});

test('resume stops when unsure', async () => {
  stored('unknown', { a: 'running' });
  const a = fakeStep('a', { checks: ['unsure'] });
  expect(await go([a])).toBe('needs_operator');
  expect(store.get('1').status).toBe('needs_operator');
  expect(a.runs).toBe(0);
});

test('resume stays unknown while the server is unreachable', async () => {
  stored('unknown', { a: 'running' });
  const a = fakeStep('a', { checks: [new ConnectionLostError('gone')] });
  expect(await go([a])).toBe('unknown');
  expect(store.get('1').status).toBe('unknown');
  expect(a.runs).toBe(0);
});

test('retry after failure continues from the failed step', async () => {
  stored('failed', { a: 'done', b: 'failed' });
  const a = fakeStep('a');
  const b = fakeStep('b', { checks: ['not_done', 'done'] });
  expect(await go([a, b])).toBe('succeeded');
  expect(a.runs).toBe(0);
  expect(b.runs).toBe(1);
});

test('retry after needs_operator checks the step before running it', async () => {
  stored('needs_operator', { a: 'running' });
  const a = fakeStep('a', { checks: ['done'] });
  expect(await go([a])).toBe('succeeded');
  expect(a.runs).toBe(0);
});

test.each([['unsure', 'unsure'], ['connection lost', new ConnectionLostError('gone')]] as const)(
  'retry after needs_operator stays there when the check is %s',
  async (_name, answer) => {
    stored('needs_operator', { a: 'running' });
    const a = fakeStep('a', { checks: [answer] });
    expect(await go([a])).toBe('needs_operator');
    expect(store.get('1').status).toBe('needs_operator');
    expect(a.runs).toBe(0);
  },
);

test('a check that breaks means unsure, and its error is redacted', async () => {
  stored('planned', { a: 'pending' });
  const a = fakeStep('a', { checks: [new Error('cannot parse s3cret')] });
  expect(await go([a], ['s3cret'])).toBe('needs_operator');
  expect(store.get('1').error).toContain('[hidden]');
  expect(store.get('1').error).not.toContain('s3cret');
});

test('secrets are hidden in stored errors', async () => {
  stored('planned', { a: 'pending' });
  const a = fakeStep('a', { run: () => { throw new Error('bad pw s3cret'); } });
  expect(await go([a], ['s3cret'])).toBe('failed');
  expect(store.get('1').error).toContain('[hidden]');
  expect(store.get('1').error).not.toContain('s3cret');
});

test('refuses steps that do not match the stored plan', async () => {
  stored('planned', { a: 'pending', b: 'pending' });
  const a = fakeStep('a');
  await expect(go([a, fakeStep('c')])).rejects.toThrow(/plan/);
  expect(a.runs).toBe(0);
  expect(store.get('1').status).toBe('planned');
});

test.each(['unknown', 'needs_operator', 'failed'] as const)(
  'a second resume of the same %s operation is refused and changes nothing',
  async (status) => {
    stored(status, { a: status === 'failed' ? 'failed' : 'running' });
    let finishCheck = (_: Check) => {};
    const first = fakeStep('a');
    first.check = () => new Promise((resolve) => { finishCheck = resolve; });
    const firstRun = go([first]);
    const second = fakeStep('a', { checks: ['not_done', 'done'] });
    const before = stepStatuses();
    await expect(go([second])).rejects.toThrow(ClusterBusyError);
    expect(second.runs).toBe(0);
    expect(stepStatuses()).toEqual(before);
    finishCheck('done');
    expect(await firstRun).toBe('succeeded');
  },
);

test('a stop during the check of a resume is checked again next time', async () => {
  stored('unknown', { a: 'running' });
  const stopped = fakeStep('a');
  stopped.check = () => new Promise(() => {});
  void go([stopped]);
  store.markInterrupted();
  const a = fakeStep('a', { checks: ['done'] });
  expect(await go([a])).toBe('succeeded');
  expect(a.runs).toBe(0);
});
