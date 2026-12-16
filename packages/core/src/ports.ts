import type { NewOperation, OperationRecord, OperationStatus, StepStatus } from './operation.ts';

export interface OperationStore {
  create(op: NewOperation): void;
  /** Throws if the operation does not exist. */
  get(id: string): OperationRecord;
  /** Throws `ClusterBusyError` if the cluster, or this operation, is already running. */
  setStatus(id: string, to: OperationStatus, error?: string): void;
  /** Refused unless the operation is `running`. */
  setStep(id: string, key: string, status: StepStatus): void;
  /** Changes every `running` operation to `unknown` and returns their ids. */
  markInterrupted(): string[];
}

export interface RemoteSession {
  exec(
    command: string,
    opts: { timeoutMs: number },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  close(): void;
}
