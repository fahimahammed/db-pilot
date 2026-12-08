import * as os from 'node:os';
import * as path from 'node:path';
import { DbpilotError, type CliPhase } from './errors.js';

/**
 * Resolve the state home directory. Precedence for S01: an explicit,
 * absolute `DBPILOT_HOME` on local disk, otherwise `~/.dbpilot`.
 * Home is normalized once here; callers use the returned value verbatim.
 */
export function resolveHome(env: NodeJS.ProcessEnv, phase: CliPhase): string {
  const raw = env['DBPILOT_HOME'];
  if (raw === undefined || raw === '') {
    return path.resolve(os.homedir(), '.dbpilot');
  }
  if (!path.isAbsolute(raw)) {
    throw new DbpilotError({
      code: 'INVALID_HOME',
      message: `DBPILOT_HOME must be an absolute path, got ${JSON.stringify(raw)}.`,
      exitCode: 2,
      phase,
      hint: 'Set DBPILOT_HOME to an absolute directory on local disk.',
    });
  }
  return path.normalize(raw);
}
