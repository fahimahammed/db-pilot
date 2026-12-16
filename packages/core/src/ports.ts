import type { Readable } from 'node:stream';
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
  /** Secrets belong in `stdin`, never in the command. */
  exec(
    command: string,
    opts: { timeoutMs: number; stdin?: string | Uint8Array | Readable },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Opens a port on this computer that leads to `127.0.0.1:remotePort` on the server. */
  forward(remotePort: number): Promise<{ port: number; close(): void }>;
  close(): void;
}
