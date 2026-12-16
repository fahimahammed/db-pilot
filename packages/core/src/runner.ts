import { ConnectionLostError, type OperationStatus } from './operation.ts';
import type { OperationStore } from './ports.ts';
import { redact } from './redact.ts';

export interface Step {
  key: string;
  /** Makes the change. */
  run(): Promise<void>;
  /** Reads the real state and changes nothing. */
  check(): Promise<'done' | 'not_done' | 'unsure'>;
}

type CheckResult =
  | { answer: 'done' | 'not_done' }
  | { answer: 'unsure' | 'lost'; message: string };

/**
 * Runs, resumes or retries an operation.
 * A step that may already have run is always checked before it is run again.
 */
export async function runOperation(
  store: OperationStore,
  id: string,
  steps: readonly Step[],
  secrets: readonly string[],
): Promise<OperationStatus> {
  const before = store.get(id);
  const samePlan =
    before.steps.length === steps.length && before.steps.every((s, i) => s.key === steps[i]?.key);
  if (!samePlan) throw new Error(`The steps do not match the stored plan of operation ${id}`);

  const describe = (key: string, error: unknown): string =>
    redact(`Step ${key}: ${error instanceof Error ? error.message : String(error)}`, secrets);

  const check = async (step: Step): Promise<CheckResult> => {
    try {
      const answer = await step.check();
      if (answer !== 'unsure') return { answer };
      return { answer, message: `Step ${step.key}: cannot tell if it finished` };
    } catch (error) {
      // A check that breaks has not told us the state, so it counts as unsure.
      const answer = error instanceof ConnectionLostError ? 'lost' : 'unsure';
      return { answer, message: describe(step.key, error) };
    }
  };

  const stop = (status: OperationStatus, message: string): OperationStatus => {
    if (status === 'needs_operator') store.setStatus(id, 'unknown', message);
    store.setStatus(id, status, message);
    return status;
  };

  if (before.status === 'unknown' || before.status === 'needs_operator') {
    for (const [i, step] of steps.entries()) {
      if (before.steps[i]?.status !== 'running') continue;
      const result = await check(step);
      if (result.answer === 'lost') return before.status;
      if (result.answer === 'unsure') {
        if (before.status === 'unknown') store.setStatus(id, 'needs_operator', result.message);
        return 'needs_operator';
      }
      store.setStep(id, step.key, result.answer === 'done' ? 'done' : 'pending');
    }
  }

  store.setStatus(id, 'running');
  const saved = new Map(store.get(id).steps.map((s) => [s.key, s.status]));

  for (const step of steps) {
    if (saved.get(step.key) === 'done') continue;

    if (saved.get(step.key) === 'failed') {
      const result = await check(step);
      if (result.answer === 'lost') return stop('unknown', result.message);
      if (result.answer === 'unsure') return stop('needs_operator', result.message);
      if (result.answer === 'done') {
        store.setStep(id, step.key, 'done');
        continue;
      }
    }

    store.setStep(id, step.key, 'running');
    try {
      await step.run();
    } catch (error) {
      // The step stays 'running', so a resume checks it first.
      if (error instanceof ConnectionLostError) return stop('unknown', describe(step.key, error));
      store.setStep(id, step.key, 'failed');
      return stop('failed', describe(step.key, error));
    }

    const result = await check(step);
    if (result.answer === 'lost') return stop('unknown', result.message);
    if (result.answer === 'unsure') return stop('needs_operator', result.message);
    if (result.answer === 'not_done') {
      store.setStep(id, step.key, 'failed');
      return stop('failed', `Step ${step.key}: it ran, but the change is not there`);
    }
    store.setStep(id, step.key, 'done');
  }

  store.setStatus(id, 'succeeded');
  return 'succeeded';
}
