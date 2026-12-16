import {
  canTransition,
  ClusterBusyError,
  type NewOperation,
  type OperationRecord,
  type OperationStatus,
  type StepStatus,
} from './operation.ts';
import type { OperationStore } from './ports.ts';

const LOCKING: readonly OperationStatus[] = ['running', 'unknown', 'needs_operator'];

/** For tests only. Follows the same rules as the SQLite store. */
export class MemoryOperationStore implements OperationStore {
  readonly #operations = new Map<string, OperationRecord>();

  create(op: NewOperation): void {
    this.#operations.set(op.id, {
      id: op.id,
      clusterId: op.clusterId,
      type: op.type,
      status: 'planned',
      requestedBy: op.requestedBy,
      error: null,
      steps: op.stepKeys.map((key) => ({ key, status: 'pending' })),
    });
  }

  get(id: string): OperationRecord {
    return structuredClone(this.#find(id));
  }

  setStatus(id: string, to: OperationStatus, error?: string): void {
    const op = this.#find(id);
    if (op.status === 'running' && to === 'running') {
      throw new ClusterBusyError(`Operation ${id} is already running`);
    }
    if (!canTransition(op.status, to)) {
      throw new Error(`Operation ${id} cannot change from ${op.status} to ${to}`);
    }
    const busy = [...this.#operations.values()].some(
      (other) => other.id !== id && other.clusterId === op.clusterId && LOCKING.includes(other.status),
    );
    if (busy && LOCKING.includes(to)) throw new ClusterBusyError(`Cluster ${op.clusterId} is busy`);
    op.status = to;
    op.error = to === 'running' ? null : (error ?? op.error);
  }

  setStep(id: string, key: string, status: StepStatus): void {
    const op = this.#find(id);
    if (op.status !== 'running') {
      throw new Error(`Operation ${id} is ${op.status}, so its steps cannot change`);
    }
    const step = op.steps.find((s) => s.key === key);
    if (!step) throw new Error(`Step ${key} of operation ${id} not found`);
    step.status = status;
  }

  markInterrupted(): string[] {
    const running = [...this.#operations.values()].filter((op) => op.status === 'running');
    for (const op of running) op.status = 'unknown';
    return running.map((op) => op.id);
  }

  #find(id: string): OperationRecord {
    const op = this.#operations.get(id);
    if (!op) throw new Error(`Operation ${id} not found`);
    return op;
  }
}
