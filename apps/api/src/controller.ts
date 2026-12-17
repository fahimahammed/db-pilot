import { randomBytes } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectMongo, sendMail } from '@dbpilot/cluster';
import { openSsh, scanHostKey } from '@dbpilot/ssh';
import { AccessStore, KeyRing, openDatabase, type Paths, SqliteOperationStore } from '@dbpilot/store';
import { type AppDeps, buildApp } from './app.ts';
import { loadWebFiles } from './web-files.ts';

const LEASE_MS = 30_000;
const RENEW_MS = 10_000;
/** Longer than the 15 s that an SSH connection may take. */
const STOP_MS = 20_000;

export interface ControllerOptions extends Paths {
  port: number;
  version?: string;
  update?: { requestFile: string; resultFile: string };
  publicUrl: URL | null;
  /** Folder of the built console. */
  webDir: string;
  /** Folder of the built helpers for database servers. */
  helperDir: string;
  /** For tests. */
  cluster?: Partial<AppDeps['cluster']>;
  logger: AppDeps['logger'];
  print(line: string): void;
  /** Another controller may be running now. Stop at once. */
  onLeaseLost(): void;
}
export interface Controller {
  url: string;
  stop(): Promise<void>;
}

export async function startController(options: ControllerOptions): Promise<Controller> {
  const { dataDir, masterKeyFile, port, publicUrl, webDir, helperDir, logger, print, onLeaseLost } = options;
  const db = openDatabase(dataDir);
  const store = new SqliteOperationStore(db);
  // The random part keeps two processes apart, even when they have the same pid in two containers.
  const owner = `${hostname()}, pid ${process.pid}, ${randomBytes(4).toString('hex')}`;
  let timer: NodeJS.Timeout | undefined;

  try {
    if (!store.acquireLease(owner, Date.now(), LEASE_MS)) {
      const holder = store.leaseHolder(Date.now()) ?? 'unknown';
      throw new Error(
        `Another controller is running (${holder}). If it just crashed, try again in 30 seconds.`,
      );
    }
    const keys = KeyRing.open(db, masterKeyFile);
    const setupCode = new AccessStore(db).hasUsers() ? null : randomBytes(16).toString('hex');
    const web = loadWebFiles(webDir);
    const importsDir = join(dataDir, 'imports');
    mkdirSync(importsDir, { recursive: true, mode: 0o700 });
    const app = await buildApp({
      db,
      keys,
      setupCode,
      publicUrl,
      web,
      now: Date.now,
      ...(options.version !== undefined && { version: options.version }),
      ...(options.update !== undefined && { update: options.update }),
      logger,
      ssh: { scanHostKey, openSsh },
      cluster: {
        connectMongo, importsDir, fetch, resolve: resolve4, sendMail,
        helperFile: (arch) => {
          const file = join(helperDir, `dbpilot-helper-linux-${arch}`);
          return existsSync(file) ? readFileSync(file) : undefined;
        },
        ...options.cluster,
      },
    });

    const url = await app.listen({ host: '127.0.0.1', port });
    timer = setInterval(() => {
      if (renewed(store, owner)) return;
      clearInterval(timer);
      onLeaseLost();
    }, RENEW_MS);
    app.worker.start();
    app.monitor.start();

    print(`dbpilot is running at ${url}`);
    if (!web) print('The web console is not built, so only the API works. Build it with: pnpm build');
    if (setupCode) {
      print('No owner yet. Only someone who can read this can create the first owner.');
      print(`Setup code: ${setupCode}`);
    }

    let stopping: Promise<void> | undefined;
    const stop = async (): Promise<void> => {
      // The lease is renewed until the last request is done.
      const closed = app.close();
      // Operations stop where they are. The next start checks the servers and continues.
      const workDone = Promise.all([app.worker.stop(), app.monitor.stop()]);
      const giveUp = new AbortController();
      await Promise.race([
        Promise.all([closed, workDone, app.handlersDone()]),
        sleep(STOP_MS, undefined, { signal: giveUp.signal }).catch(() => {}),
      ]);
      giveUp.abort();
      app.server.closeAllConnections();
      await closed;
      clearInterval(timer);
      store.releaseLease(owner);
      db.close();
    };
    return { url, stop: () => (stopping ??= stop()) };
  } catch (error) {
    clearInterval(timer);
    store.releaseLease(owner);
    db.close();
    throw error;
  }
}

function renewed(store: SqliteOperationStore, owner: string): boolean {
  try {
    return store.acquireLease(owner, Date.now(), LEASE_MS);
  } catch {
    return false;
  }
}
