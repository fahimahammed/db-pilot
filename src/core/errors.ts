export const EXIT = {
  SUCCESS: 0,
  FAILURE: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  UNQUALIFIED: 4,
  TRANSPORT: 5,
  STATE_CONFLICT: 6,
  UNKNOWN_OUTCOME: 7,
  CRITICAL: 8,
} as const;

export type CliPhase = 'init' | 'doctor';

export interface DbpilotErrorOptions {
  code: string;
  message: string;
  exitCode: number;
  phase: CliPhase;
  hint?: string | undefined;
  data?: unknown;
}

export class DbpilotError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly phase: CliPhase;
  readonly hint: string | undefined;
  readonly data: unknown;
  readonly retryable = false as const;

  constructor(options: DbpilotErrorOptions) {
    super(options.message);
    this.name = 'DbpilotError';
    this.code = options.code;
    this.exitCode = options.exitCode;
    this.phase = options.phase;
    this.data = options.data;
    if (options.hint !== undefined) {
      this.hint = options.hint;
    }
  }
}

export function usageError(phase: CliPhase, message: string, hint?: string): DbpilotError {
  return new DbpilotError({ code: 'USAGE_ERROR', message, exitCode: EXIT.USAGE, phase, hint });
}

export function unsafeState(phase: CliPhase, message: string, hint?: string): DbpilotError {
  return new DbpilotError({
    code: 'UNSAFE_STATE',
    message,
    exitCode: EXIT.STATE_CONFLICT,
    phase,
    hint,
  });
}

export function unexpectedError(phase: CliPhase, message: string): DbpilotError {
  return new DbpilotError({ code: 'UNEXPECTED_ERROR', message, exitCode: EXIT.FAILURE, phase });
}
