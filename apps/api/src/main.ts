import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathsFrom } from '@dbpilot/store';
import { type Controller, startController } from './controller.ts';

const { env } = process;

function portFrom(text: string | undefined): number {
  const port = Number(text || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DBPILOT_PORT must be a number from 1 to 65535');
  }
  return port;
}

function publicUrlFrom(text: string | undefined): URL | null {
  if (!text) return null;
  if (!URL.canParse(text) || new URL(text).protocol !== 'https:') {
    throw new Error('DBPILOT_PUBLIC_URL must be an address that starts with https://');
  }
  return new URL(text);
}

const UPDATE_RESULTS = '/var/lib/dbpilot-update';
/** Written by the release. */
const versionFile = fileURLToPath(new URL('../../../VERSION', import.meta.url));
let controller: Controller | undefined;
async function shutDown(code: number): Promise<void> {
  // Do not wait forever for a server that does not answer.
  setTimeout(() => process.exit(code), 30_000).unref();
  await controller?.stop();
  process.exit(code);
}

try {
  controller = await startController({
    ...pathsFrom(env),
    port: portFrom(env['DBPILOT_PORT']),
    version: existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : 'dev',
    // Only the installer creates the folder of the updater's results.
    ...(existsSync(UPDATE_RESULTS) && {
      update: { requestFile: join(pathsFrom(env).dataDir, 'update', 'request.json'), resultFile: join(UPDATE_RESULTS, 'result.json') },
    }),
    webDir: fileURLToPath(new URL('../../web/dist', import.meta.url)),
    helperDir: fileURLToPath(new URL('../../../helper/dist', import.meta.url)),
    publicUrl: publicUrlFrom(env['DBPILOT_PUBLIC_URL']),
    logger: { level: env['DBPILOT_LOG_LEVEL'] || 'info' },
    print: (line) => console.log(line),
    onLeaseLost: () => {
      console.error('Error: this controller lost its lease. Another one may be running. Stopping.');
      void shutDown(1);
    },
  });
  process.once('SIGTERM', () => void shutDown(0));
  process.once('SIGINT', () => void shutDown(0));
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
