import { randomUUID } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import {
  Cloudflare, type ClusterDeps, isReservedUser, type Monitor, namesOf, newPassword, type OperationType, nameOfNumber, parseAllowed, updateFor,
  type Place, placement, type PlacedServer, planCluster, planGrow, planRemove, planReplace, whyNotReplace, planOperation, resolveDomain, secretContext, type StartInput, type Worker,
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
const PlaceBody = z.strictObject({ server: z.string().max(32), address: IPv4, publicAddress: IPv4.optional() });
const ItemState = z.enum(['saving', 'ready', 'deleting']);
const value = z.number().nullable();

const Summary = z.object({
  id: z.string(), name: z.string(), status: z.enum(['creating', 'ready', 'deleting', 'deleted']), version: z.string(),
  servers: z.array(z.string()), level: z.enum(['high', 'reduced', 'copy', 'single', 'stopped', 'unknown']),
  problem: z.string().nullable(), operationId: z.string().nullable(),
});
const Detail = Summary.extend({
  maxConnections: z.number(), zone: z.string().nullable(),
  certificateExpiresAt: z.string(),
  /** How to connect. The password is never part of it. */
  connectionString: z.string(),
  /** Who can use this address, when not everyone can. */
  connectionNote: z.string().nullable(),
  members: z.array(z.object({
    name: z.string(), server: z.string(), location: z.string(), address: z.string(), publicAddress: z.string(), isJoining: z.boolean(),
    state: z.enum(['primary', 'secondary', 'copying', 'away', 'other', 'unknown']), votes: z.boolean(), lagSeconds: value,
    lastWriteAt: value, problem: z.string().nullable(), diskUsedPercent: value, cpuPercent: value,
  })),
  /** The newest failovers and switchovers. */
  elections: z.array(z.object({ primary: z.string(), at: z.number(), seenAt: z.number() })),
  /** The newest tested patch, or null when the database runs it. */
  updateAvailable: z.string().nullable(),
  maintenance: z.object({
    weekday: z.number(), hour: z.number(), auto: z.boolean(), allowDowntime: z.boolean(), notBefore: z.number().nullable(),
    lastRunAt: z.number().nullable(),
  }).nullable(),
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
    const nodes = clusters.members(c.id).filter((n, _, all) => n.state === 'member' || all.every((a) => a.state !== 'member'));
    const login = `${user?.username ?? '<user>'}:${password}`;
    const path = user?.database ?? '<database>';
    const pool = `maxPoolSize=${poolSize(c.maxConnections, instances)}`;
    if (c.zone) return `mongodb+srv://${login}@${namesOf(c.name, c.zone).base}/${path}?${pool}`;
    // Behind NAT the replica set knows itself by its private address, so drivers must not look for members.
    const isDirect = nodes.length === 1 && nodes[0]?.address !== nodes[0]?.publicAddress;
    const mode = isDirect ? 'directConnection=true' : `replicaSet=${c.name}`;
    const hosts = nodes.map((n) => `${isDirect ? n.publicAddress : n.address}:27017`).join();
    return `mongodb://${login}@${hosts}/${path}?tls=true&authSource=admin&${mode}&${pool}`;
  };

  const connectionNote = (c: ClusterRecord): string | null => {
    const nodes = clusters.members(c.id);
    return c.zone === null && nodes.length > 1 && nodes.some((n) => n.address !== n.publicAddress)
      ? 'This address works only inside the private network of the servers. Use a DNS name for applications elsewhere.' : null;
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

  /** Refuses one machine twice. One place for several servers needs the consent of a person. */
  const choosePlaces = (old: readonly PlacedServer[], wanted: z.infer<typeof PlaceBody>[], accepted: boolean): Place[] => {
    const chosen = wanted.map((w) => ({ ...w, record: servers.getByName(w.server) }));
    if (old.length + chosen.length > 1) {
      const { problem, warnings } = placement([...old, ...chosen.map(({ record, address }) => ({ ...record, address }))]);
      if (problem !== null) throw new HttpError(400, 'bad_input', problem);
      if (warnings.length > 0 && !accepted) throw new HttpError(422, 'not_confirmed', `${warnings.join(' ')} Confirm that you accept this`);
    }
    return chosen.map(({ server, address, publicAddress = address }) => ({ serverId: freeServer(server), address, publicAddress }));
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
  ): string =>
    begin(req, reply, type, target, () => {
      if (type === 'forget') worker.abandon(cluster.id);
      // `save` runs only when nothing else is unfinished.
      return planOperation(clusterDeps, cluster.id, type, actorOf(req).email, save);
    });

  const begin = (req: FastifyRequest, reply: FastifyReply, type: OperationType, target: string, plan: () => string): string => {
    const operationId = change(req, { action: `cluster.${type}`, target }, plan);
    worker.wake();
    reply.code(202).header('location', `/api/operations/${operationId}`);
    return operationId;
  };

  const summary = (c: ClusterRecord) => {
    const { level, problem } = monitor.health(c.id);
    return {
      id: c.id, name: c.name, status: c.status, version: c.version,
      servers: clusters.members(c.id).map((n) => servers.get(n.serverId).name), level, problem,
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
      const nodes = clusters.members(c.id);
      const health = monitor.health(c.id);
      return {
        ...summary(c),
        maxConnections: c.maxConnections, zone: c.zone,
        certificateExpiresAt: new Date(Math.min(...nodes.map((n) => n.certificateExpiresAt))).toISOString(),
        connectionString: connectionString(c, null, '<password>'),
        connectionNote: connectionNote(c),
        members: nodes.map((n) => {
          const { name: server, location } = servers.get(n.serverId);
          const seen = health.members.find((m) => m.nodeId === n.id);
          return {
            name: nameOfNumber(n.number), server, location, address: n.address, publicAddress: n.publicAddress, isJoining: n.state === 'joining',
            state: seen?.state ?? 'unknown' as const, votes: seen?.votes ?? false, lagSeconds: seen?.lagSeconds ?? null,
            lastWriteAt: seen?.lastWriteAt ?? null, problem: seen?.problem ?? null,
            diskUsedPercent: seen?.metrics?.diskUsedPercent ?? null, cpuPercent: seen?.metrics?.cpuPercent ?? null,
          };
        }),
        elections: clusters.elections(c.id, 10),
        updateAvailable: updateFor(c.version),
        maintenance: (({ clusterId: _, ...m }) => m)(clusters.maintenance(c.id) ?? { clusterId: '', weekday: 0, hour: 0, auto: false, allowDowntime: false, notBefore: null, lastRunAt: null }),
        latestOperation: worker.latest(c.id) ?? null,
        users: clusters.users(c.id),
        rules: clusters.rules(c.id),
        backups: backupsOf(c.id),
        metrics: health.metrics,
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
          /** Two more servers, for a highly available database. */
          others: z.array(PlaceBody).max(2).default([]),
          acceptPlacement: z.boolean().default(false),
        }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const { name, server, address, publicAddress, maxConnections, others, acceptPlacement } = req.body;
      if (others.length === 1) throw new HttpError(400, 'bad_input', 'others: choose one or three servers. Two would look safer than they are');
      const [first, ...rest] = choosePlaces([], [{ server, address, publicAddress }, ...others], acceptPlacement);
      if (!first) throw new HttpError(400, 'bad_input', 'server: choose a server');
      const { operationId } = change(req, { action: 'cluster.create', target: name }, () =>
        planCluster(clusterDeps, { name, maxConnections, ...first, others: rest }, actorOf(req).email));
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

  /** Empties a server that held a deleted database. The data of that database is gone for good. */
  app.post(
    '/api/servers/:name/reset',
    {
      config: { access: ['owner'] },
      schema: {
        params: z.object({ name: z.string().max(32) }),
        body: z.strictObject({ confirm: z.string().max(100) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const server = servers.getByName(req.params.name);
      if (req.body.confirm !== server.name) throw new HttpError(422, 'not_confirmed', 'Type the name of the server to confirm');
      const held = clusters.clusterOnServer(server.id);
      if (!held) throw new ConflictError(`${server.name} holds no old data`);
      if (held.status !== 'deleted' && held.nodeState !== 'removed') {
        throw new ConflictError(`${server.name} is in use by "${held.name}". Delete that database first`);
      }
      const operationId = change(req, { action: 'server.reset', target: server.name }, () =>
        planOperation(clusterDeps, held.clusterId, 'reset-server', actorOf(req).email, () => ({ params: { nodeId: held.nodeId } })));
      worker.wake();
      return reply.code(202).header('location', `/api/operations/${operationId}`).send({ operationId });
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
            ({ params: { previousCertificates: clusters.members(c.id).map((n) => n.certificate) } })),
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
      const nodes = clusters.members(c.id);
      const names = namesOf(c.name, settings.zone);
      if (nodes.some((n) => n.hostname !== null && n.hostname !== names.member(n.number))) {
        throw new ConflictError('This database already has names in another zone');
      }
      return {
        operationId: start(req, reply, c, 'dns', c.name, () =>
          ({ params: { zone: settings.zone, previousCertificates: nodes.map((n) => n.certificate) } })),
      };
    },
  );

  const placed = (c: ClusterRecord): PlacedServer[] =>
    clusters.members(c.id).map((n) => ({ ...servers.get(n.serverId), address: n.address }));
  /** The operation checks this again. Here it saves a new server from being used for nothing. */
  const mustBeHealthy = (c: ClusterRecord, leaving?: number): void => {
    const { level, members } = monitor.health(c.id);
    const problem = level === 'unknown' ? null : whyNotReplace(members, leaving === undefined ? undefined : leaving - 1);
    if (problem !== null) throw new ConflictError(problem);
  };
  const memberOf = (c: ClusterRecord, name: string, { confirm, serverIsGone }: { confirm: string; serverIsGone: boolean }) => {
    const member = clusters.members(c.id).find((n) => nameOfNumber(n.number) === name);
    if (!member) throw new NotFoundError('This server is not part of the database');
    if (confirm !== name) throw new HttpError(422, 'not_confirmed', `Type ${name} to confirm`);
    const server = servers.get(member.serverId).name;
    const seen = monitor.health(c.id).members.find((m) => m.nodeId === member.id);
    if (serverIsGone && seen && seen.state !== 'away' && seen.state !== 'unknown') {
      throw new ConflictError(`${server} answers, so it is not gone. Let dbpilot stop it`);
    }
    if (!serverIsGone && seen?.state === 'away') {
      throw new ConflictError(`${server} does not answer. Start it again, or confirm that it is gone for good`);
    }
    return member;
  };

  app.post(
    '/api/clusters/:name/members',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName,
        body: z.strictObject({ servers: z.array(PlaceBody).min(1).max(2), acceptPlacement: z.boolean().default(false) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      mustBeHealthy(c);
      const places = choosePlaces(placed(c), req.body.servers, req.body.acceptPlacement);
      return { operationId: begin(req, reply, 'grow', c.name, () => planGrow(clusterDeps, c.id, places, actorOf(req).email)) };
    },
  );

  const MemberPath = ByName.extend({ member: z.string().max(8) });
  const Leaving = { confirm: z.string().max(100), serverIsGone: z.boolean().default(false) };

  app.post(
    '/api/clusters/:name/members/:member/replace',
    {
      config: { access: CHANGE },
      schema: {
        params: MemberPath, body: PlaceBody.extend({ ...Leaving, acceptPlacement: z.boolean().default(false) }), response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const { server, address, publicAddress, serverIsGone, acceptPlacement } = req.body;
      const old = memberOf(c, req.params.member, req.body);
      mustBeHealthy(c, old.number);
      const others = placed(c).filter((s) => s.name !== servers.get(old.serverId).name);
      const [place] = choosePlaces(others, [{ server, address, publicAddress }], acceptPlacement);
      if (!place) throw new HttpError(400, 'bad_input', 'server: choose a server');
      return {
        operationId: begin(req, reply, 'replace-member', `${c.name}/${req.params.member}`, () => {
          if (serverIsGone) worker.abandon(c.id);
          return planReplace(clusterDeps, c.id, old.id, place, serverIsGone, actorOf(req).email);
        }),
      };
    },
  );

  app.delete(
    '/api/clusters/:name/members/:member',
    { config: { access: CHANGE }, schema: { params: MemberPath, body: z.strictObject(Leaving), response: { 202: Started } } },
    async (req, reply) => {
      const c = ready(req.params.name);
      const { serverIsGone } = req.body;
      const old = memberOf(c, req.params.member, req.body);
      return {
        operationId: begin(req, reply, 'remove-member', `${c.name}/${req.params.member}`, () => {
          if (serverIsGone) worker.abandon(c.id);
          return planRemove(clusterDeps, c.id, old.id, serverIsGone, actorOf(req).email);
        }),
      };
    },
  );

  app.post(
    '/api/clusters/:name/switchover',
    { config: { access: CHANGE }, schema: { params: ByName, response: { 202: Started } } },
    async (req, reply) => {
      const c = ready(req.params.name);
      const primary = monitor.health(c.id).members.find((m) => m.state === 'primary');
      if (!primary) throw new ConflictError('dbpilot does not know the primary at this moment. Try again in a minute');
      if (clusters.members(c.id).length < 3) throw new ConflictError('Only a database with three servers can switch');
      mustBeHealthy(c);
      return { operationId: start(req, reply, c, 'switchover', c.name, () => ({ params: { from: primary.nodeId } })) };
    },
  );

  /** The only way to a forced configuration: an owner, a typed name, and a statement about the other servers. */
  app.post(
    '/api/clusters/:name/recover',
    {
      config: { access: ['owner'] },
      schema: {
        params: ByName,
        body: z.strictObject({ survivor: z.string().max(8), confirm: z.string().max(100), othersAreDestroyed: z.literal(true) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      if (req.body.confirm !== c.name) throw new HttpError(422, 'not_confirmed', 'Type the name of the database to confirm');
      const survivor = clusters.members(c.id).find((n) => nameOfNumber(n.number) === req.body.survivor);
      if (!survivor) throw new NotFoundError('This server is not part of the database');
      if (monitor.health(c.id).level !== 'stopped') {
        throw new ConflictError('The database has a primary, or dbpilot does not know its state. Recovery is only for a database that stopped');
      }
      return {
        operationId: begin(req, reply, 'recover', `${c.name}/${req.body.survivor}`, () => {
          worker.abandon(c.id);
          return planOperation(clusterDeps, c.id, 'recover', actorOf(req).email, () => ({ params: { survivor: survivor.id } }));
        }),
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
