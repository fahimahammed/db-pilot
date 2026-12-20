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
  /** Where it stands, in the words of a person. */
  location: string;
  /** The database whose data is on this server. */
  usedBy: string | null;
  /** The database is deleted, so the old data can be removed and the server used again. */
  canReset: boolean;
}
export interface CheckResult {
  ready: boolean;
  findings: { code: string; level: 'block' | 'warn'; message: string }[];
}
export interface Started {
  operationId: string;
}
export interface StartedWithPassword extends Started {
  password: string;
  connectionString: string;
}
export interface DatabaseSummary {
  id: string;
  name: string;
  status: 'creating' | 'ready' | 'deleting' | 'deleted';
  version: string;
  servers: string[];
  level: 'high' | 'reduced' | 'copy' | 'single' | 'stopped' | 'unknown';
  problem: string | null;
  /** The operation that is not finished yet. */
  operationId: string | null;
}
type ItemState = 'saving' | 'ready' | 'deleting';
export interface DatabaseUser {
  username: string;
  database: string;
  role: 'read' | 'readWrite';
  state: ItemState;
}
export interface AccessRule {
  id: string;
  purpose: 'database' | 'ssh';
  value: string;
  note: string;
  resolved: string[];
  state: ItemState;
}
/** `null` means unknown, never zero. */
export interface Metrics {
  at: number;
  role: 'primary' | 'secondary' | 'other' | null;
  uptimeSeconds: number | null;
  cpuPercent: number | null;
  memoryUsedPercent: number | null;
  diskUsedPercent: number | null;
  diskFreeBytes: number | null;
  diskReadBytesPerSecond: number | null;
  diskWriteBytesPerSecond: number | null;
  networkInBytesPerSecond: number | null;
  networkOutBytesPerSecond: number | null;
  connections: number | null;
  connectionLimit: number | null;
  operationsPerSecond: number | null;
  cacheUsedPercent: number | null;
  replicationLagSeconds: number | null;
  oplogWindowSeconds: number | null;
}
export interface Database extends DatabaseSummary {
  maxConnections: number;
  zone: string | null;
  certificateExpiresAt: string;
  connectionString: string;
  /** Who can use this address, when not everyone can. */
  connectionNote: string | null;
  members: Member[];
  /** The newest failovers and switchovers, newest first. Times in milliseconds. */
  elections: { primary: string; at: number; seenAt: number }[];
  /** The newest tested patch, or null when the database runs it. */
  updateAvailable: string | null;
  maintenance: Maintenance;
  latestOperation: { id: string; type: string; status: OperationStatus } | null;
  users: DatabaseUser[];
  rules: AccessRule[];
  /** Null until backups are set up. `to` is in seconds. */
  backups: { state: 'saving' | 'ready'; to: number | null; problem: string | null } | null;
  metrics: Metrics | null;
}
export type Level = DatabaseSummary['level'];
export interface Member {
  /** n1, n2…, never used again. */
  name: string;
  server: string;
  location: string;
  address: string;
  publicAddress: string;
  /** Still copying data, or a join that did not finish. */
  isJoining: boolean;
  state: 'primary' | 'secondary' | 'copying' | 'away' | 'other' | 'unknown';
  votes: boolean;
  lagSeconds: number | null;
  /** In milliseconds. */
  lastWriteAt: number | null;
  problem: string | null;
  diskUsedPercent: number | null;
  cpuPercent: number | null;
}
/** In seconds since 1970. */
export interface Alert {
  key: string;
  clusterId: string | null;
  kind: 'problem' | 'event';
  text: string;
  openedAt: number;
  closedAt: number | null;
}
export interface Alerts {
  open: Alert[];
  recent: Alert[];
  mail: {
    host: string; port: number; security: 'tls' | 'starttls'; username: string; hasPassword: boolean; sender: string;
    recipients: string[]; error: string | null;
  } | null;
  heartbeat: { host: string | null; lastAt: number | null; error: string | null };
}
export interface Maintenance {
  weekday: number;
  hour: number;
  auto: boolean;
  allowDowntime: boolean;
  notBefore: number | null;
  lastRunAt: number | null;
}
export interface Range {
  from: number;
  to: number;
}
export interface BackupSummary {
  id: string;
  name: string;
  isDeleted: boolean;
  state: 'saving' | 'ready';
  /** The newest second that can be restored. */
  to: number | null;
  problem: string | null;
  lastProof: number | null;
}
export interface BackupDetail extends BackupSummary {
  endpoint: string;
  bucket: string;
  prefix: string;
  isProtected: boolean;
  retentionDays: number;
  startMinute: number;
  at: number | null;
  ranges: Range[];
  gaps: Range[];
  problems: string[];
  backups: {
    name: string;
    status: 'done' | 'error' | 'broken';
    size: number;
    label: string;
    keep: boolean;
    requestedBy: string;
  }[];
  restores: {
    id: string;
    target: string | null;
    wanted: string;
    isDrill: boolean;
    startedAt: number;
    seconds: number | null;
    report: { collections: number; documents: number; indexes: number; users: number } | null;
  }[];
}
export interface ControllerBackup {
  bucket: string | null;
  endpoint: string | null;
  isProtected: boolean;
  hasRecoveryKey: boolean;
  lastAt: number | null;
  problem: string | null;
  serversWithKeyFiles: string[];
}
export interface Operation {
  id: string;
  clusterId: string;
  /** Null when the database was not created by this version. */
  clusterName: string | null;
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
  /** Such as not_confirmed. */
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const READ_TIMEOUT_MS = 10_000;
/** A check asks the server several questions, and each one may be slow. */
const WORK_TIMEOUT_MS = 180_000;

export async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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
    const { message, error } = (answer ?? {}) as { message?: unknown; error?: unknown };
    throw new ApiError(status, typeof message === 'string' ? message : `The controller answered with error ${status}`,
      typeof error === 'string' ? error : null);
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
