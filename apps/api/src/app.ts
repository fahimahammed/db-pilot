import { ConflictError, NotFoundError, type RemoteSession } from '@dbpilot/core';
import type { SshTarget } from '@dbpilot/ssh';
import { AccessStore, AuditStore, type Database, type KeyRing, type NewAuditEvent } from '@dbpilot/store';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import fastify, { type FastifyRequest, type FastifyServerOptions } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ANY_ROLE, authorizer, refuseOtherSites } from './access.ts';
import { HttpError } from './http-error.ts';
import type { ClusterDeps } from '@dbpilot/cluster';
import { Monitor, Worker } from '@dbpilot/cluster';
import { adminRoutes } from './routes/admin.ts';
import { backupRoutes } from './routes/backups.ts';
import { clusterRoutes } from './routes/clusters.ts';
import { upkeepRoutes } from './routes/upkeep.ts';
import { operationRoutes } from './routes/operations.ts';
import { serverRoutes } from './routes/servers.ts';
import { sessionRoutes } from './routes/session.ts';
import { addSecurityHeaders, assetRoutes, isPage, type WebFiles } from './web-files.ts';

export interface AppDeps {
  db: Database;
  keys: KeyRing;
  /** Needed to create the first owner. Null when dbpilot is already set up. */
  setupCode: string | null;
  /** The HTTPS address of a proxy on this computer, or null without one. */
  publicUrl: URL | null;
  /** The built console, or null when there is none. */
  web: WebFiles | null;
  now: () => number;
  /** The release that runs, or dev. The updater waits for it in /api/health. */
  version?: string;
  /** Where the root updater takes requests and leaves its result. Only installed controllers have it. */
  update?: { requestFile: string; resultFile: string };
  logger: FastifyServerOptions['logger'];
  ssh: {
    scanHostKey(t: { host: string; port: number }): Promise<string>;
    openSsh(t: SshTarget, expectedFingerprint: string): Promise<RemoteSession>;
  };
  /** What operations on database servers need, beside the things above. */
  cluster: Pick<ClusterDeps, 'connectMongo' | 'helperFile' | 'importsDir' | 'resolve' | 'fetch' | 'wait' | 'sendMail'>;
  /** For tests of the rules that apply to every route. */
  extraRoutes?: (app: App) => void;
  onRoute?: (method: string, url: string) => void;
}

/** What every group of routes gets. */
export interface RouteDeps extends AppDeps {
  access: AccessStore;
  audit: AuditStore;
  /**
   * Makes a change and its audit record in one transaction. The rights of the caller are checked
   * again inside it, because they may have ended while the request was waiting.
   */
  change<T>(req: FastifyRequest, event: ChangeEvent, work: () => T): T;
}
export type ChangeEvent = Pick<NewAuditEvent, 'action' | 'target'> & {
  /** Only for routes where nobody is signed in yet. */
  actor?: { id?: string; email: string };
};

declare module 'fastify' {
  interface FastifyInstance {
    /** Resolves when no route is working any more, also for clients that are gone. */
    handlersDone(): Promise<unknown>;
    /** Runs operations. Start it only while holding the controller lease. */
    worker: Worker;
    monitor: Monitor;
  }
}

function createFastify({ logger, publicUrl }: AppDeps) {
  return fastify({
    ...(logger !== undefined && { logger }),
    bodyLimit: 64 * 1024,
    exposeHeadRoutes: false,
    forceCloseConnections: 'idle',
    // The whole request must arrive in this time.
    requestTimeout: 30_000,
    // Believe the address that our own proxy reports, and nothing before it.
    ...(publicUrl && {
      trustProxy: (address: string, hop: number) => hop === 0 && address === '127.0.0.1',
    }),
  }).withTypeProvider<ZodTypeProvider>();
}
export type App = ReturnType<typeof createFastify>;

export async function buildApp(deps: AppDeps): Promise<App> {
  const { db, now } = deps;
  const access = new AccessStore(db);
  const audit = new AuditStore(db);
  const app = createFastify(deps);

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.removeContentTypeParser('text/plain');

  const running = new Set<Promise<unknown>>();
  app.decorate('handlersDone', () => Promise.allSettled(running));
  app.addHook('onRoute', (route) => {
    if (route.config?.access === undefined) {
      throw new Error(`Route ${String(route.method)} ${route.url} has no config.access`);
    }
    for (const method of [route.method].flat()) deps.onRoute?.(method, route.url);
    const { handler } = route;
    route.handler = async function (req, reply) {
      const work = Promise.resolve(handler.call(this, req, reply));
      running.add(work);
      try {
        return await work;
      } finally {
        running.delete(work);
      }
    };
  });
  await app.register(cookie);
  await app.register(swagger, {
    openapi: { info: { title: 'dbpilot', version: '0' } },
    transform: jsonSchemaTransform,
  });

  app.decorateRequest('actorOrNull', null);
  app.decorateRequest('sessionToken', null);
  const authorize = authorizer(access, audit, now);
  app.addHook('onRequest', async (req) => {
    refuseOtherSites(req, deps.publicUrl);
    authorize(req);
  });
  // Again, now that the body has arrived: a client can take its time to send it.
  app.addHook('preHandler', async (req) => authorize(req));
  let stopping = false;
  app.addHook('preClose', async () => {
    stopping = true;
  });
  app.addHook('onSend', async (_req, reply) => {
    addSecurityHeaders(reply);
    if (stopping) reply.header('connection', 'close');
  });

  const clusterDeps: ClusterDeps = {
    ...deps.cluster, db, keys: deps.keys, now, openSsh: deps.ssh.openSsh,
    log: (message, error) => app.log.warn({ err: error }, message),
  };
  const worker = new Worker(clusterDeps);
  const monitor = new Monitor(clusterDeps, worker);
  app.decorate('worker', worker);
  app.decorate('monitor', monitor);

  const { web } = deps;
  app.setNotFoundHandler((req, reply) => {
    if (web && isPage(req)) return reply.type('text/html; charset=utf-8').send(web.page);
    return reply.code(404).send({ error: 'not_found', message: 'Not found' });
  });
  app.setErrorHandler((error, req, reply) => {
    const { status, code, message } = describeError(error);
    if (status >= 500) req.log.error({ err: error }, 'request failed');
    return reply.code(status).send({ error: code, message });
  });

  const routeDeps: RouteDeps = {
    ...deps,
    access,
    audit,
    change: (req, { action, target, actor }, work) => {
      const outcome = db
        .transaction(() => {
          try {
            authorize(req);
          } catch (denied) {
            // Returned, not thrown, so that the audit record of the refusal is saved.
            return { denied };
          }
          const result = work();
          audit.record({
            actor: actor?.email ?? req.actorOrNull?.email ?? 'unknown',
            actorId: actor?.id ?? req.actorOrNull?.id,
            tokenId: req.actorOrNull?.tokenId,
            ip: req.ip,
            action,
            target,
            result: 'ok',
          });
          return { result };
        })
        .immediate();
      if ('denied' in outcome) throw outcome.denied;
      return outcome.result;
    },
  };

  app.get(
    '/api/health',
    { config: { access: 'public' }, schema: { response: { 200: z.object({ ok: z.boolean(), version: z.string() }) } } },
    async () => ({ ok: true, version: deps.version ?? 'dev' }),
  );
  app.get('/api/openapi.json', { config: { access: ANY_ROLE }, schema: { hide: true } }, async () =>
    app.swagger(),
  );
  sessionRoutes(app, routeDeps);
  adminRoutes(app, routeDeps);
  serverRoutes(app, routeDeps);
  operationRoutes(app, routeDeps);
  const services = { deps: clusterDeps, worker, monitor };
  const tools = clusterRoutes(app, routeDeps, services);
  backupRoutes(app, routeDeps, services, tools);
  upkeepRoutes(app, routeDeps, services, tools);
  if (web) assetRoutes(app, web);
  deps.extraRoutes?.(app);

  await app.ready();
  return app;
}

function describeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof HttpError) {
    return { status: error.statusCode, code: error.code, message: error.message };
  }
  if (error instanceof ConflictError) return { status: 409, code: 'conflict', message: error.message };
  if (error instanceof NotFoundError) return { status: 404, code: 'not_found', message: error.message };
  if (hasZodFastifySchemaValidationErrors(error)) {
    // Say which field is wrong, but not what was sent: it may be a password.
    const message = error.validation
      .map((v) =>
        // The name of an unknown field is input too.
        v.keyword === 'unrecognized_keys'
          ? 'the body has an unknown field'
          : `${v.instancePath.replace(/^\//, '').replaceAll('/', '.') || 'body'}: ${v.message}`)
      .join('. ');
    return { status: 400, code: 'bad_input', message };
  }
  const status = (error as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return { status, code: 'bad_request', message: 'The request is not valid' };
  }
  return { status: 500, code: 'internal', message: 'Something went wrong. The controller log has details' };
}
