import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Role } from '@dbpilot/core';
import { AccessStore, AuditStore, KeyRing, openDatabase } from '@dbpilot/store';
import type { InjectOptions } from 'fastify';
import { type AppDeps, buildApp } from './app.ts';

export const SETUP_CODE = 'setup-code-for-tests';
export const PASSWORD = 'correct horse battery';
const HOUR = 3_600_000;

/** For tests only. A complete app on a temporary database, without a network port. */
export async function testApp(changes: Partial<AppDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dbpilot-api-'));
  const dataDir = join(dir, 'state');
  const db = openDatabase(dataDir);
  const keys = KeyRing.open(db, join(dir, 'master.key'));
  mkdirSync(join(dir, 'imports'));
  const clock = { now: 1_800_000_000_000 };
  const logs: string[] = [];
  const app = await buildApp({
    db,
    keys,
    setupCode: SETUP_CODE,
    publicUrl: null,
    web: null,
    now: () => clock.now,
    logger: { level: 'trace', stream: { write: (line: string) => logs.push(line) } },
    ssh: {
      scanHostKey: async () => { throw new Error('not expected'); },
      openSsh: async () => { throw new Error('not expected'); },
    },
    cluster: {
      connectMongo: async () => { throw new Error('not expected'); },
      helperFile: () => undefined,
      importsDir: join(dir, 'imports'),
      resolve: async () => { throw new Error('not expected'); },
      fetch: async () => { throw new Error('not expected'); },
    },
    ...changes,
  });
  const access = new AccessStore(db);
  const audit = new AuditStore(db);

  const call = async (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    { body, cookie, token, headers }: {
      body?: object | undefined; cookie?: string | undefined; token?: string | undefined;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const options: InjectOptions = {
      method,
      url,
      headers: {
        ...(cookie && { cookie: `dbpilot_session=${cookie}` }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...headers,
      },
    };
    if (body) options.payload = body;
    const response = await app.inject(options);
    const set = response.cookies.find((c) => c.name === 'dbpilot_session');
    return {
      status: response.statusCode,
      body: response.body === '' ? undefined : response.json(),
      text: response.body,
      headers: response.headers,
      set,
      cookie: set?.value,
    };
  };

  /** A ready user with a full session and an API token, without the slow password hash. */
  const user = (role: Role, email = `${role}@example.com`) => {
    const { id } = access.createUser({ email, role });
    access.setPassword(id, 'unusable');
    access.confirmTotp(id, 0);
    return {
      id,
      email,
      cookie: access.createSession(id, 'full', clock.now, HOUR),
      token: access.createToken({ userId: id, name: 'test', role }, clock.now, HOUR).token,
    };
  };

  const close = async () => {
    await app.worker.stop();
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { app, db, dir, dataDir, keys, access, audit, clock, logs, call, user, close };
}
export type TestApp = Awaited<ReturnType<typeof testApp>>;
