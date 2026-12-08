import type { FsState } from '../adapters/fs-state.js';
import { DbpilotError } from './errors.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorFailure {
  code: string;
  message: string;
  hint?: string | undefined;
}

export interface DoctorResult {
  home: string;
  healthy: boolean;
  checks: DoctorCheck[];
  error?: DoctorFailure | undefined;
}

/**
 * Read-only local doctor. Reports missing or unsafe state without changing it.
 * The first underlying failure is kept so the runner can report its code;
 * an unhealthy result maps to exit 8.
 */
export function doctorLocal(fsState: FsState): DoctorResult {
  const home = fsState.home;
  const checks: DoctorCheck[] = [];
  try {
    fsState.assertTrusted('doctor');
    checks.push({
      name: 'home-trusted',
      ok: true,
      detail: 'State home is a real path inside the trusted root.',
    });
    fsState.assertOwnership('doctor');
    checks.push({ name: 'home-owned', ok: true, detail: 'State home is owned by the current user.' });
    const snapshot = fsState.readSnapshot('doctor');
    fsState.parseServersSnapshot(snapshot.serversText, 'doctor');
    checks.push({ name: 'config', ok: true, detail: 'config.yaml exists with safe permissions and schema v1.' });
    checks.push({ name: 'servers', ok: true, detail: 'servers.yaml exists with safe permissions and schema v1.' });
    void snapshot;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'Unknown state error.';
    checks.push({ name: 'state', ok: false, detail });
    const failure: DoctorFailure =
      error instanceof DbpilotError
        ? { code: error.code, message: error.message, hint: error.hint }
        : { code: 'DOCTOR_CRITICAL', message: detail };
    return { home, healthy: false, checks, error: failure };
  }
  return { home, healthy: true, checks };
}
