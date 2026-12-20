import { randomUUID } from 'node:crypto';
import {
  collectFacts,
  ConflictError,
  evaluatePreflight,
  HOST_KEY,
  HOST_NAME,
  HostKeyMismatchError,
  LOGIN_NAME,
  redact,
  safeText,
  SERVER_NAME,
} from '@dbpilot/core';
import { ClusterStore, readServerKey, sealServerKey, ServerStore } from '@dbpilot/store';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorOf, ANY_ROLE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';
import { HttpError } from '../http-error.ts';

const Host = z.string().regex(HOST_NAME, 'enter an IP address or host name');
const Port = z.int().min(1).max(65535).default(22);
const ServerView = z.object({
  id: z.string(), name: z.string(), host: z.string(), port: z.number(),
  username: z.string(), hostKey: z.string(),
  /** Where it stands, in the words of a person. */
  location: z.string(),
  /** The database whose data is on this server. A deleted database keeps its data there. */
  usedBy: z.string().nullable(),
  /** The database is deleted, so the old data can be removed and the server used again. */
  canReset: z.boolean(),
});
const Location = z.string().trim().max(60);
const FindingView = z.object({
  code: z.string(), level: z.enum(['block', 'warn']), message: z.string(),
});

/** These routes connect to servers, but only to read. Changes belong to operations. */
export function serverRoutes(app: App, deps: RouteDeps): void {
  const { audit, change, keys, ssh } = deps;
  const servers = new ServerStore(deps.db);
  const clusters = new ClusterStore(deps.db);

  /** Runs SSH work. A failure is recorded and explained without secrets. */
  const connecting = async <T>(
    req: FastifyRequest,
    { action, target, secrets = [] }: { action: string; target: string; secrets?: string[] },
    work: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await work();
    } catch (cause) {
      const { id, email, tokenId } = actorOf(req);
      audit.record({ actor: email, actorId: id, tokenId, ip: req.ip, action, target, result: 'failed' });
      if (cause instanceof HostKeyMismatchError) {
        throw new HttpError(
          409,
          'host_key_changed',
          "The server's host key is not the confirmed one, so dbpilot did not log in. Compare the fingerprint in your provider's console",
          { cause },
        );
      }
      // Servers can put text in errors.
      const message = safeText(redact(cause instanceof Error ? cause.message : String(cause), secrets));
      throw new HttpError(502, 'server_failed', message);
    }
  };

  app.get(
    '/api/servers',
    {
      config: { access: ANY_ROLE },
      schema: { response: { 200: z.object({ servers: z.array(ServerView) }) } },
    },
    async () => ({
      servers: servers.list().map((s) => {
        const held = clusters.clusterOnServer(s.id);
        return { ...s, usedBy: held?.name ?? null, canReset: held !== undefined && (held.status === 'deleted' || held.nodeState === 'removed') };
      }),
    }),
  );

  app.post(
    '/api/servers/scan',
    {
      config: { access: ['owner'] },
      schema: {
        body: z.strictObject({ host: Host, port: Port }),
        response: { 200: z.object({ hostKey: z.string() }) },
      },
    },
    async (req) => {
      const { host, port } = req.body;
      const event = { action: 'server.scan', target: `${host}:${port}` };
      const hostKey = await connecting(req, event, () => ssh.scanHostKey({ host, port }));
      return change(req, event, () => ({ hostKey }));
    },
  );

  app.post(
    '/api/servers',
    {
      config: { access: ['owner'] },
      schema: {
        body: z.strictObject({
          name: z.string().regex(SERVER_NAME, 'start with a letter, then use a-z, 0-9 and "-", at most 32'),
          host: Host,
          port: Port,
          username: z.string().regex(LOGIN_NAME, 'enter the login user of the server'),
          location: Location.default(''),
          privateKey: z.string().min(1).max(20_000),
          hostKey: z.string().regex(HOST_KEY, 'enter the fingerprint that you confirmed'),
        }),
        response: { 201: z.object({ id: z.string() }) },
      },
    },
    async (req, reply) => {
      const { name, host, port, username, privateKey, hostKey, location } = req.body;
      if (servers.list().some((s) => s.name === name)) {
        throw new ConflictError(`A server named ${name} already exists`);
      }
      const event = { action: 'server.add', target: name };
      await connecting(req, { ...event, secrets: [privateKey] }, async () => {
        (await ssh.openSsh({ host, port, username, privateKey }, hostKey)).close();
      });
      const id = randomUUID();
      const keySealed = sealServerKey(keys, id, privateKey);
      change(req, event, () =>
        servers.add({ id, name, host, port, username, keyPath: null, keySealed, hostKey, location: safeText(location) }),
      );
      return reply.code(201).send({ id });
    },
  );

  app.patch(
    '/api/servers/:name',
    {
      config: { access: ['owner'] },
      schema: {
        params: z.object({ name: z.string().max(32) }), body: z.strictObject({ location: Location }),
        response: { 200: z.object({ location: z.string() }) },
      },
    },
    async (req) => {
      const { id, name } = servers.getByName(req.params.name);
      const location = safeText(req.body.location);
      return change(req, { action: 'server.location', target: name }, () => {
        servers.setLocation(id, location);
        return { location };
      });
    },
  );

  app.post(
    '/api/servers/:name/check',
    {
      config: { access: ['owner', 'operator'] },
      schema: {
        params: z.object({ name: z.string().max(32) }),
        response: { 200: z.object({ ready: z.boolean(), findings: z.array(FindingView) }) },
      },
    },
    async (req) => {
      const server = servers.getByName(req.params.name);
      const { name, host, port, username, hostKey } = server;
      const event = { action: 'server.check', target: name };
      const facts = await connecting(req, event, async () => {
        const privateKey = readServerKey(server, () => keys);
        const session = await ssh.openSsh({ host, port, username, privateKey }, hostKey);
        try {
          return await collectFacts(session);
        } finally {
          session.close();
        }
      });
      // dbpilot itself installed MongoDB and took full sudo away on a server that it uses.
      const used = clusters.clusterOnServer(server.id) !== undefined;
      const findings = evaluatePreflight(facts).filter((f) => !used || !['mongodb', 'sudo'].includes(f.code));
      return change(req, event, () => ({
        ready: !findings.some((f) => f.level === 'block'),
        findings,
      }));
    },
  );
}
