import { randomUUID } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import {
  Cloudflare, type ClusterDeps, isReservedUser, type Monitor, namesOf, newPassword, type OperationType, parseAllowed,
  planCluster, planOperation, resolveDomain, secretContext, type StartInput, type Worker,
} from '@dbpilot/cluster';
import { ConflictError, NotFoundError, safeText, SERVER_NAME } from '@dbpilot/core';
import { BackupStore, type ClusterRecord, ClusterStore, ServerStore } from '@dbpilot/store';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorOf, ANY_ROLE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';
import { HttpError } from '../http-error.ts';
import { POLLED } from './operations.ts';

export const CHANGE = ['owner', 'operator'] as const;
const DATABASE = /^[A-Za-z0-9_-]{1,63}$/;
const ARCHIVE = /^[\w][\w.-]{0,199}$/;
const DRIVER_DEFAULT_POOL = 100;

export const ByName = z.object({ name: z.string().max(32) });
export const ClusterName = z.string().regex(SERVER_NAME, 'start with a letter, then use a-z, 0-9 and "-", at most 32')
  .refine((s) => !s.endsWith('-'), 'it cannot end with "-"');
export const IPv4 = z.string().refine((s) => isIPv4(s), 'enter an IPv4 address');
const DatabaseName = z.string().regex(DATABASE, 'use letters, numbers, "_" and "-", at most 63')
  .refine((s) => !['admin', 'local', 'config', 'dbpilot'].includes(s.toLowerCase()), 'this name is reserved');
const Username = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, 'start with a letter, then use letters, numbers, "_" and "-"')
  .refine((s) => !isReservedUser(s), 'names that start with dbpilot- are reserved');
export const Connections = z.int().min(50).max(64_000);
const ItemState = z.enum(['saving', 'ready', 'deleting']);
const value = z.number().nullable();

const Summary = z.object({
  id: z.string(), name: z.string(), status: z.enum(['creating', 'ready', 'deleting', 'deleted']), version: z.string(),
  server: z.string(), problem: z.string().nullable(), operationId: z.string().nullable(),
});
const Detail = Summary.extend({
  maxConnections: z.number(), address: z.string(), publicAddress: z.string(), zone: z.string().nullable(),
  certificateExpiresAt: z.string(),
  /** How to connect. The password is never part of it. */
  connectionString: z.string(),
  latestOperation: z.object({ id: z.string(), type: z.string(), status: z.string() }).nullable(),
  users: z.array(z.object({ username: z.string(), database: z.string(), role: z.enum(['read', 'readWrite']), state: ItemState })),
  rules: z.array(z.object({
    id: z.string(), purpose: z.enum(['database', 'ssh']), value: z.string(), note: z.string(),
    resolved: z.array(z.string()), state: ItemState,
  })),
  /** Null until backups are set up. `to` is the newest second that can be restored. */
  backups: z.object({ state: z.enum(['saving', 'ready']), to: z.number().nullable(), problem: z.string().nullable() }).nullable(),
  metrics: z.object({
    at: z.number(), role: z.enum(['primary', 'secondary', 'other']).nullable(), uptimeSeconds: value, cpuPercent: value,
    memoryUsedPercent: value, diskUsedPercent: value, diskFreeBytes: value, diskReadBytesPerSecond: value,
    diskWriteBytesPerSecond: value, networkInBytesPerSecond: value, networkOutBytesPerSecond: value, connections: value,
    connectionLimit: value, operationsPerSecond: value, cacheUsedPercent: value, replicationLagSeconds: value,
    oplogWindowSeconds: value,
  }).nullable(),
});
export const Started = z.object({ operationId: z.string() });
const StartedWithPassword = Started.extend({ password: z.string(), connectionString: z.string() });

export interface ClusterServices {
  deps: ClusterDeps;
  worker: Worker;
  monitor: Monitor;
}
/** What other routes about databases use too. */
export interface ClusterTools {
  ready(name: string): ClusterRecord;
  start(
    req: FastifyRequest, reply: FastifyReply, cluster: ClusterRecord, type: OperationType, target: string,
    save: () => StartInput | undefined,
  ): string;
  freeServer(name: string): string;
}

/** The largest pool for each app instance that keeps all of them below 80% of the limit. */
export const poolSize = (maxConnections: number, instances: number): number =>
  Math.max(1, Math.min(DRIVER_DEFAULT_POOL, Math.floor((maxConnections * 0.8) / instances)));

/** Every change is saved as an operation. The worker does it, and no route changes a server itself. */
export function clusterRoutes(app: App, deps: RouteDeps, { deps: clusterDeps, worker, monitor }: ClusterServices): ClusterTools {
  const { change, db, keys } = deps;
  const clusters = new ClusterStore(db);
  const servers = new ServerStore(db);
  const backups = new BackupStore(db);

  const connectionString = (c: ClusterRecord, user: { username: string; database: string } | null, password: string, instances = 1) => {
    const node = clusters.node(c.id);
    const login = `${user?.username ?? '<user>'}:${password}`;
    const path = user?.database ?? '<database>';
    const pool = `maxPoolSize=${poolSize(c.maxConnections, instances)}`;
    if (c.zone) return `mongodb+srv://${login}@${namesOf(c.name, c.zone).base}/${path}?${pool}`;
    // Behind NAT the replica set knows itself by its private address, so drivers must not look for members.
    const mode = node.address === node.publicAddress ? `replicaSet=${c.name}` : 'directConnection=true';
    return `mongodb://${login}@${node.publicAddress}:27017/${path}?tls=true&authSource=admin&${mode}&${pool}`;
  };

  const ready = (name: string): ClusterRecord => {
    const cluster = clusters.getByName(name);
    if (cluster.status !== 'ready') throw new ConflictError('This database is not ready yet');
    return cluster;
  };

  const freeServer = (name: string): string => {
    const server = servers.getByName(name);
    const used = clusters.clusterOnServer(server.id);
    if (used) throw new ConflictError(`${server.name} already holds the data of "${used.name}". Use a new server`);
    return server.id;
  };

  const backupsOf = (id: string) => {
    const settings = backups.settings(id);
    const view = monitor.backups.view(id);
    return settings && view ? { state: settings.state, to: view.ranges.at(-1)?.to ?? null, problem: view.problems[0] ?? null } : null;
  };

  /** Saves the wanted state, the operation and the audit record together. */
  const start = (
    req: FastifyRequest, reply: FastifyReply, cluster: ClusterRecord, type: OperationType, target: string,
    save: () => StartInput | undefined,
  ): string => {
    const operationId = change(req, { action: `cluster.${type}`, target }, () => {
      if (type === 'forget') worker.abandon(cluster.id);
      // `save` runs only when nothing else is unfinished.
      return planOperation(clusterDeps, cluster.id, type, actorOf(req).email, save);
    });
    worker.wake();
    reply.code(202).header('location', `/api/operations/${operationId}`);
    return operationId;
  };

  const summary = (c: ClusterRecord) => {
    const { metrics, problem } = monitor.health(c.id);
    return {
      id: c.id, name: c.name, status: c.status, version: c.version,
      server: servers.get(clusters.node(c.id).serverId).name,
      problem: problem ?? (metrics && metrics.role !== 'primary' ? 'The database has no primary, so it refuses writes' : null),
      operationId: worker.unfinished(c.id)?.id ?? null,
    };
  };

  app.get(
    '/api/clusters',
    {
      config: { access: ANY_ROLE }, logLevel: POLLED,
      schema: { response: { 200: z.object({ clusters: z.array(Summary) }) } },
    },
    async () => ({ clusters: clusters.list().map(summary) }),
  );

  app.get(
    '/api/clusters/:name',
    { config: { access: ANY_ROLE }, logLevel: POLLED, schema: { params: ByName, response: { 200: Detail } } },
    async (req) => {
      const c = clusters.getByName(req.params.name);
      const { address, publicAddress, certificateExpiresAt } = clusters.node(c.id);
      return {
        ...summary(c),
        maxConnections: c.maxConnections, address, publicAddress, zone: c.zone,
        certificateExpiresAt: new Date(certificateExpiresAt).toISOString(),
        connectionString: connectionString(c, null, '<password>'),
        latestOperation: worker.latest(c.id) ?? null,
        users: clusters.users(c.id),
        rules: clusters.rules(c.id),
        backups: backupsOf(c.id),
        metrics: monitor.health(c.id).metrics,
      };
    },
  );

  app.get(
    '/api/clusters/:name/ca.pem',
    { config: { access: ANY_ROLE }, schema: { params: ByName } },
    async (req, reply) => {
      const c = clusters.getByName(req.params.name);
      return reply
        .type('application/x-pem-file')
        .header('content-disposition', `attachment; filename="${c.name}-ca.pem"`)
        .send(c.caCertificate);
    },
  );

  app.post(
    '/api/clusters',
    {
      config: { access: CHANGE },
      schema: {
        body: z.strictObject({
          name: ClusterName,
          server: z.string().max(32),
          /** On a network interface of the server. */
          address: IPv4,
          /** What applications use, when a provider translates it to `address`. */
          publicAddress: IPv4.optional(),
          maxConnections: Connections.default(1000),
        }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const { name, address, publicAddress = address, maxConnections } = req.body;
      const serverId = freeServer(req.body.server);
      const { operationId } = change(req, { action: 'cluster.create', target: name }, () =>
        planCluster(clusterDeps, { name, serverId, address, publicAddress, maxConnections }, actorOf(req).email));
      worker.wake();
      return reply.code(202).header('location', `/api/operations/${operationId}`).send({ operationId });
    },
  );

  app.delete(
    '/api/clusters/:name',
    {
      config: { access: ['owner'] },
      schema: {
        params: ByName,
        body: z.strictObject({ confirm: z.string().max(100), serverIsGone: z.boolean().default(false), lastBackup: z.boolean().default(false) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = clusters.getByName(req.params.name);
      if (req.body.confirm !== c.name) {
        throw new HttpError(422, 'not_confirmed', 'Type the name of the database to confirm');
      }
      const { serverIsGone, lastBackup } = req.body;
      if (lastBackup && serverIsGone) throw new HttpError(400, 'bad_input', 'lastBackup: a server that is gone cannot make a backup');
      if (lastBackup && backups.settings(c.id)?.state !== 'ready') throw new ConflictError('This database has no backup storage, so it cannot make a last backup');
      return {
        operationId: start(req, reply, c, serverIsGone ? 'forget' : 'delete', c.name, () => ({ params: { lastBackup } })),
      };
    },
  );

  const UserPath = ByName.extend({ username: z.string().max(64) });
  const Instances = z.int().min(1).max(1000).default(1);

  app.post(
    '/api/clusters/:name/users',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName,
        body: z.strictObject({
          username: Username, database: DatabaseName, role: z.enum(['read', 'readWrite']).default('readWrite'),
          /** How many copies of the application run at once. */
          instances: Instances,
        }),
        response: { 202: StartedWithPassword },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const { username, database, role, instances } = req.body;
      const password = newPassword();
      const operationId = start(req, reply, c, 'save-user', `${c.name}/${username}`, () => {
        clusters.addUser({ clusterId: c.id, username, database, role });
        return { params: { username }, secret: password };
      });
      return { operationId, password, connectionString: connectionString(c, { username, database }, password, instances) };
    },
  );

  app.post(
    '/api/clusters/:name/users/:username/password',
    {
      config: { access: CHANGE },
      schema: { params: UserPath, body: z.strictObject({ instances: Instances }), response: { 202: StartedWithPassword } },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const user = clusters.user(c.id, req.params.username);
      const password = newPassword();
      const operationId = start(req, reply, c, 'save-user', `${c.name}/${user.username}`, () => {
        clusters.setUserState(c.id, user.username, 'saving');
        return { params: { username: user.username }, secret: password };
      });
      return { operationId, password, connectionString: connectionString(c, user, password, req.body.instances) };
    },
  );

  app.delete(
    '/api/clusters/:name/users/:username',
    { config: { access: CHANGE }, schema: { params: UserPath, response: { 202: Started } } },
    async (req, reply) => {
      const c = ready(req.params.name);
      const { username } = clusters.user(c.id, req.params.username);
      return {
        operationId: start(req, reply, c, 'delete-user', `${c.name}/${username}`, () => {
          clusters.setUserState(c.id, username, 'deleting');
          return { params: { username } };
        }),
      };
    },
  );

  app.post(
    '/api/clusters/:name/access',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName,
        body: z.strictObject({
          value: z.string().min(1).max(260), purpose: z.enum(['database', 'ssh']).default('database'),
          note: z.string().max(100).default(''), confirm: z.string().max(100).optional(),
        }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const { purpose, confirm } = req.body;
      const parsed = parseAllowed(req.body.value);
      if ('problem' in parsed) throw new HttpError(400, 'bad_input', parsed.problem);
      if (parsed.everyone && confirm !== parsed.value) {
        throw new HttpError(
          422, 'not_confirmed',
          `${parsed.value} lets nearly everyone on the internet try to log in. Type ${parsed.value} again to confirm`,
        );
      }
      const isDomain = parsed.kind === 'domain';
      const resolved = isDomain
        ? await resolveDomain(clusterDeps, parsed.value).catch((cause: unknown) => {
            throw new HttpError(400, 'bad_input', `${parsed.value} has no usable IPv4 address now`, { cause });
          })
        : [parsed.value];
      return {
        operationId: start(req, reply, c, 'access', `${c.name}: allow ${parsed.value}`, () => {
          clusters.addRule({
            id: randomUUID(), clusterId: c.id, purpose, value: parsed.value, note: safeText(req.body.note), resolved,
            resolvedAt: isDomain ? new Date(deps.now()).toISOString() : null,
          });
          return undefined;
        }),
      };
    },
  );

  app.delete(
    '/api/clusters/:name/access/:id',
    {
      config: { access: CHANGE },
      schema: { params: ByName.extend({ id: z.string().max(64) }), response: { 202: Started } },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const rule = clusters.rules(c.id).find((r) => r.id === req.params.id);
      if (!rule) throw new NotFoundError('This access rule does not exist');
      return {
        operationId: start(req, reply, c, 'access', `${c.name}: remove ${rule.value}`, () => {
          clusters.markRuleDeleting(c.id, rule.id);
          return undefined;
        }),
      };
    },
  );

  app.post(
    '/api/clusters/:name/connections',
    {
      config: { access: CHANGE },
      schema: { params: ByName, body: z.strictObject({ maxConnections: Connections }), response: { 202: Started } },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      return {
        operationId: start(req, reply, c, 'connections', c.name, () => {
          clusters.setMaxConnections(c.id, req.body.maxConnections);
          return undefined;
        }),
      };
    },
  );

  for (const [path, type] of [['certificate', 'certificate'], ['firewall-test', 'firewall-test']] as const) {
    app.post(
      `/api/clusters/:name/${path}`,
      { config: { access: CHANGE }, schema: { params: ByName, response: { 202: Started } } },
      async (req, reply) => {
        const c = ready(req.params.name);
        return {
          operationId: start(req, reply, c, type, c.name, () =>
            ({ params: { previousCertificate: clusters.node(c.id).certificate } })),
        };
      },
    );
  }

  app.post(
    '/api/clusters/:name/dns',
    { config: { access: CHANGE }, schema: { params: ByName, response: { 202: Started } } },
    async (req, reply) => {
      const c = ready(req.params.name);
      const settings = clusters.dns();
      if (!settings) throw new ConflictError('Save the Cloudflare settings first');
      const { hostname, certificate } = clusters.node(c.id);
      if (hostname !== null && hostname !== namesOf(c.name, settings.zone).member) {
        throw new ConflictError('This database already has names in another zone');
      }
      return {
        operationId: start(req, reply, c, 'dns', c.name, () =>
          ({ params: { zone: settings.zone, previousCertificate: certificate } })),
      };
    },
  );

  app.get(
    '/api/dns',
    { config: { access: ANY_ROLE }, schema: { response: { 200: z.object({ zone: z.string().nullable() }) } } },
    async () => ({ zone: clusters.dns()?.zone ?? null }),
  );

  app.post(
    '/api/dns',
    {
      config: { access: ['owner'] },
      schema: {
        body: z.strictObject({ zone: z.string().min(1).max(253), token: z.string().regex(/^[\w-]{20,200}$/, 'enter the API token') }),
        response: { 200: z.object({ zone: z.string() }) },
      },
    },
    async (req) => {
      const parsed = parseAllowed(req.body.zone);
      if ('problem' in parsed || parsed.kind !== 'domain') throw new HttpError(400, 'bad_input', 'zone: enter a domain');
      const zone = parsed.value;
      const zoneId = await new Cloudflare(req.body.token, clusterDeps.fetch).findZone(zone).catch((cause: unknown) => {
        throw new HttpError(502, 'cloudflare_failed', safeText(cause instanceof Error ? cause.message : String(cause)), { cause });
      });
      return change(req, { action: 'dns.save', target: zone }, () => {
        clusters.saveDns({ zone, zoneId, tokenSealed: keys.seal(req.body.token, secretContext.dns) });
        return { zone };
      });
    },
  );

  app.get(
    '/api/imports',
    {
      config: { access: CHANGE },
      schema: {
        response: { 200: z.object({ folder: z.string(), files: z.array(z.object({ name: z.string(), bytes: z.number() })) }) },
      },
    },
    async () => {
      const folder = clusterDeps.importsDir;
      const files = [];
      for (const name of (await readdir(folder)).sort()) {
        const info = ARCHIVE.test(name) ? await lstat(join(folder, name)).catch(() => undefined) : undefined;
        if (info?.isFile()) files.push({ name, bytes: info.size });
      }
      return { folder, files };
    },
  );

  app.post(
    '/api/clusters/:name/imports',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName,
        body: z.strictObject({ file: z.string().regex(ARCHIVE, 'choose a file from the list'), from: DatabaseName, to: DatabaseName }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const { file, from, to } = req.body;
      const info = await lstat(join(clusterDeps.importsDir, file)).catch(() => undefined);
      if (!info?.isFile() || info.size === 0) throw new NotFoundError('This file does not exist, or it is empty');
      const params = { file, from, to, bytes: info.size, gzip: await isGzip(join(clusterDeps.importsDir, file)) };
      return { operationId: start(req, reply, c, 'import', `${c.name}/${to}`, () => ({ params })) };
    },
  );

  app.post(
    '/api/operations/:id/resume',
    {
      config: { access: CHANGE },
      schema: { params: z.object({ id: z.string().max(100) }), response: { 202: Started } },
    },
    async (req, reply) => {
      const { id } = req.params;
      change(req, { action: 'operation.resume', target: id }, () => worker.resume(id));
      worker.wake();
      return reply.code(202).send({ operationId: id });
    },
  );
  return { ready, start, freeServer };
}

async function isGzip(file: string): Promise<boolean> {
  const handle = await open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(2), 0, 2, 0);
    return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  } finally {
    await handle.close();
  }
}
