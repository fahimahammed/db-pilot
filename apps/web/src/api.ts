import type { OperationStatus, Role, StepStatus } from '@dbpilot/core';

export interface State {
  step: 'setup' | 'signed_out' | 'enroll_2fa' | 'verify_2fa' | 'signed_in';
  user: { email: string; role: Role } | null;
  hasRecoveryKey: boolean | null;
}
export interface Server {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  hostKey: string;
}
export interface CheckResult {
  ready: boolean;
  findings: { code: string; level: 'block' | 'warn'; message: string }[];
}
export interface Operation {
  id: string;
  clusterId: string;
  type: string;
  status: OperationStatus;
  requestedBy: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  steps: { key: string; status: StepStatus }[];
}
export interface User {
  id: string;
  email: string;
  role: Role;
  ready: boolean;
}

export class ApiError extends Error {
  /** 0 when the controller could not be reached. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const READ_TIMEOUT_MS = 10_000;
/** A check asks the server several questions, and each one may be slow. */
const WORK_TIMEOUT_MS = 180_000;

export async function request<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: object,
): Promise<T> {
  const init: RequestInit = {
    method,
    signal: AbortSignal.timeout(method === 'GET' ? READ_TIMEOUT_MS : WORK_TIMEOUT_MS),
  };
  if (body) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  let status: number;
  let text: string;
  try {
    const response = await fetch(path, init);
    status = response.status;
    text = await response.text();
  } catch {
    const lost = 'Cannot reach the controller. Check that it is running and that your SSH tunnel is open.';
    // A change may have been saved before the connection was lost.
    const unsure = ' Your last step may or may not have finished, so check before you repeat it.';
    throw new ApiError(0, method === 'GET' ? lost : lost + unsure);
  }
  const answer = parse(text);
  if (status >= 400) {
    const message = (answer as { message?: unknown } | undefined)?.message;
    throw new ApiError(status, typeof message === 'string' ? message : `The controller answered with error ${status}`);
  }
  return answer as T;
}

/** A proxy in front of the controller can answer with something that is not JSON. */
function parse(text: string): unknown {
  try {
    return text === '' ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
