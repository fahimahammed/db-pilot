export const OPERATION_STATUSES = [
  'planned', 'running', 'succeeded', 'failed', 'unknown', 'needs_operator', 'cancelled',
] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];
export const STEP_STATUSES = ['pending', 'running', 'done', 'failed'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

const ALLOWED: Record<OperationStatus, readonly OperationStatus[]> = {
  planned: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'unknown'],
  unknown: ['running', 'needs_operator'],
  failed: ['running'],
  needs_operator: ['running'],
  succeeded: [],
  cancelled: [],
};

export function canTransition(from: OperationStatus, to: OperationStatus): boolean {
  return ALLOWED[from].includes(to);
}

export interface OperationRecord {
  id: string;
  clusterId: string;
  type: string;
  status: OperationStatus;
  requestedBy: string;
  error: string | null;
  steps: { key: string; status: StepStatus }[];
}

export interface NewOperation {
  id: string;
  clusterId: string;
  type: string;
  requestedBy: string;
  stepKeys: string[];
}

/** The outcome on the server is unknown. Never treat this as success or plain failure. */
export class ConnectionLostError extends Error {
  override name = 'ConnectionLostError';
}
export class ClusterBusyError extends Error {
  override name = 'ClusterBusyError';
}
export class HostKeyMismatchError extends Error {
  override name = 'HostKeyMismatchError';
}
