import type { DoctorResult } from '../core/doctor.js';
import type { InitResult } from '../core/state.js';

export type OutputFormat = 'text' | 'json';

interface Envelope {
  schemaVersion: 1;
  ok: boolean;
  command: string;
  operationId: null;
  data: unknown;
  warnings: string[];
  error?: { code: string; message: string; phase: string; hint?: string | undefined; retryable: boolean };
}

/**
 * Render a successful result. JSON goes to stdout as one v1 envelope;
 * text goes to stdout as labeled lines. Progress stays on stderr (S01 has none).
 */
export function renderSuccess(command: string, data: unknown, format: OutputFormat, stdout: NodeJS.WritableStream): void {
  if (format === 'json') {
    const envelope: Envelope = {
      schemaVersion: 1,
      ok: true,
      command,
      operationId: null,
      data,
      warnings: [],
    };
    stdout.write(`${JSON.stringify(envelope)}\n`);
    return;
  }
  for (const line of toTextLines(command, data)) {
    stdout.write(`${line}\n`);
  }
}

/** Render a failure envelope / message: result to stdout, nothing else. */
export function renderFailure(
  command: string,
  error: { code: string; message: string; phase: string; hint?: string | undefined; retryable: boolean },
  format: OutputFormat,
  stdout: NodeJS.WritableStream,
  data: unknown = null,
): void {
  if (format === 'json') {
    const envelope: Envelope = {
      schemaVersion: 1,
      ok: false,
      command,
      operationId: null,
      data,
      warnings: [],
      error,
    };
    stdout.write(`${JSON.stringify(envelope)}\n`);
    return;
  }
  const hint = error.hint !== undefined ? ` (${error.hint})` : '';
  stdout.write(`${error.code}: ${sanitize(error.message)}${sanitize(hint)}\n`);
}

function toTextLines(command: string, data: unknown): string[] {
  if (command === 'init' && isInitData(data)) {
    const verb = data.initialized ? 'initialized' : 'already initialized';
    return [
      `local state ${verb}: ${data.home}`,
      `config.yaml: ${data.config}`,
      `servers.yaml: ${data.servers}`,
    ].map(sanitize);
  }
  if (command === 'doctor' && isDoctorData(data)) {
    const status = data.healthy ? 'healthy' : 'critical';
    return [`local state ${status}: ${data.home}`, ...data.checks.map((c) => `${c.ok ? 'ok' : 'fail'} ${c.name}: ${c.detail}`)].map(
      sanitize,
    );
  }
  return [sanitize(JSON.stringify(data))];
}

/** Strip terminal control characters from rendered text (untrusted labels). */
function sanitize(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1F\x7F]/g, '');
}

function isInitData(data: unknown): data is InitResult {
  return typeof data === 'object' && data !== null && 'home' in data && 'initialized' in data;
}

function isDoctorData(data: unknown): data is DoctorResult {
  return typeof data === 'object' && data !== null && 'healthy' in data && 'checks' in data;
}
