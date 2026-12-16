import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Paths {
  dataDir: string;
  masterKeyFile: string;
}

/** The same places for the controller and the CLI. */
export function pathsFrom(env: NodeJS.ProcessEnv): Paths {
  const dataDir = env['DBPILOT_DATA_DIR'] || join(homedir(), '.dbpilot');
  return {
    dataDir,
    masterKeyFile: env['DBPILOT_MASTER_KEY_FILE'] || join(dataDir, 'master.key'),
  };
}
