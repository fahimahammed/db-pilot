import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isOwnAddress } from '@dbpilot/backup';
import { checkHeartbeatUrl, nameOfNumber, planUpdate, readLogs, secretContext, updateFor } from '@dbpilot/cluster';
import { ConflictError, isNewerVersion, NotFoundError, safeText } from '@dbpilot/core';
import { AlertStore, ClusterStore, SqliteOperationStore } from '@dbpilot/store';
import { z } from 'zod';
import { actorOf, ANY_ROLE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';
import { HttpError } from '../http-error.ts';
import { ByName, CHANGE, type ClusterServices, type ClusterTools, Started } from './clusters.ts';
import { POLLED } from './operations.ts';

const Email = z.email({ error: 'enter an email address' }).max(254);
const AlertView = z.object({
  key: z.string(), clusterId: z.string().nullable(), kind: z.enum(['problem', 'event']), text: z.string(),
  openedAt: z.number(), closedAt: z.number().nullable(),
});
const MailView = z.object({
  host: z.string(), port: z.number(), security: z.enum(['tls', 'starttls']), username: z.string(), hasPassword: z.boolean(),
  sender: z.string(), recipients: z.array(z.string()), error: z.string().nullable(),
});
const Event = z.object({ at: z.number(), message: z.string() });
const MaintenanceBody = z.strictObject({
  weekday: z.int().min(0).max(6), hour: z.int().min(0).max(23), auto: z.boolean(), allowDowntime: z.boolean().default(false),
  notBefore: z.iso.datetime({ error: 'enter a time in UTC' }).nullable().default(null),
});

/** A mail server name or address that does not lead back to this computer or to cloud credentials. */
const MailHost = z.string().min(1).max(253).regex(/^[A-Za-z0-9.:-]+$/, 'enter a host name or an IP address')
  .refine((h) => h !== 'localhost' && !h.endsWith('.localhost') && !(isIP(h) && isOwnAddress(h)), 'the mail server cannot be this computer');

export function upkeepRoutes(app: App, deps: RouteDeps, { deps: clusterDeps, worker, monitor }: ClusterServices, tools: ClusterTools): void {
  const { change, db, keys } = deps;
  const alerts = new AlertStore(db);
  const clusters = new ClusterStore(db);
  const operations = new SqliteOperationStore(db);
  const { ready } = tools;

  const mailView = () => {
    const mail = alerts.mail();
    if (!mail) return null;
    const { passwordSealed, ...rest } = mail;
    return { ...rest, hasPassword: passwordSealed !== null, error: alerts.mailError() };
  };

  app.get(
    '/api/alerts',
    {
      config: { access: ANY_ROLE }, logLevel: POLLED,
      schema: {
        response: {
          200: z.object({
            open: z.array(AlertView), recent: z.array(AlertView), mail: MailView.nullable(),
            heartbeat: z.object({ host: z.string().nullable(), lastAt: z.number().nullable(), error: z.string().nullable() }),
          }),
        },
      },
    },
    async () => ({
      open: alerts.list({ open: true }), recent: alerts.list({ open: false, limit: 50 }), mail: mailView(),
      heartbeat: monitor.heartbeat.state(),
    }),
  );

  app.put(
    '/api/alerts/mail',
    {
      config: { access: ['owner'] },
      schema: {
        body: z.strictObject({
          host: MailHost, port: z.int().min(1).max(65535), security: z.enum(['tls', 'starttls']),
          username: z.string().max(254).default(''),
          /** Empty keeps the saved one. */
          password: z.string().max(500).optional(),
          sender: Email, recipients: z.array(Email).min(1).max(20),
        }),
        response: { 200: MailView },
      },
    },
    async (req) => {
      const { password, ...rest } = req.body;
      const old = alerts.mail();
      const keeps = password === undefined || password === '';
      // A saved password goes only to the server and user it was entered for.
      if (keeps && rest.username !== '' && old?.passwordSealed && (old.host !== rest.host || old.username !== rest.username)) {
        throw new HttpError(422, 'password_needed', 'Enter the password again for a new mail server or user');
      }
      const passwordSealed = keeps
        ? (rest.username === '' ? null : (old?.passwordSealed ?? null))
        : keys.seal(password, secretContext.mail);
      change(req, { action: 'alerts.mail', target: rest.host }, () => alerts.saveMail({ ...rest, passwordSealed }));
      const view = mailView();
      if (!view) throw new Error('The mail settings were not saved');
      return view;
    },
  );

  app.post(
    '/api/alerts/mail/test',
    { config: { access: ['owner'] }, schema: { response: { 200: z.object({ sent: z.boolean() }) } } },
    async (req) => {
      try {
        await monitor.alerts.test();
      } catch (error) {
        throw new HttpError(422, 'mail_failed', safeText(error instanceof Error ? error.message : String(error)), { cause: error });
      }
      change(req, { action: 'alerts.mail.test', target: alerts.mail()?.host ?? '' }, () => null);
      return { sent: true };
    },
  );

  app.put(
    '/api/alerts/heartbeat',
    {
      config: { access: ['owner'] },
      schema: { body: z.strictObject({ url: z.string().max(500) }), response: { 200: z.object({ host: z.string() }) } },
    },
    async (req) => {
      const url = await checkHeartbeatUrl(req.body.url, clusterDeps.resolve).catch((error: unknown) => {
        throw new HttpError(422, 'bad_heartbeat', safeText(error instanceof Error ? error.message : String(error)), { cause: error });
      });
      change(req, { action: 'alerts.heartbeat', target: url.hostname }, () => monitor.heartbeat.store(url));
      // The service learns at once that the controller is there.
      await monitor.heartbeat.beat(true, deps.now());
      return { host: url.hostname };
    },
  );

  app.delete(
    '/api/alerts/heartbeat',
    { config: { access: ['owner'] }, schema: { response: { 204: z.null() } } },
    async (req, reply) => {
      change(req, { action: 'alerts.heartbeat.delete', target: monitor.heartbeat.state().host ?? '' }, () => monitor.heartbeat.forget());
      return reply.code(204).send(null);
    },
  );

  const Result = z.object({ ok: z.boolean(), version: z.string(), from: z.string(), at: z.number(), error: z.string().optional() });
  /** Written by root. A file that does not parse is shown as no result. */
  const readJson = (file: string | undefined): unknown => {
    try {
      return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    } catch {
      return null;
    }
  };
  const current = deps.version ?? 'dev';

  app.get(
    '/api/controller',
    {
      config: { access: ['owner'] },
      schema: { response: { 200: z.object({ version: z.string(), requested: z.string().nullable(), result: Result.nullable() }) } },
    },
    async () => {
      const requested = readJson(deps.update?.requestFile) as { version?: unknown } | null;
      const result = Result.safeParse(readJson(deps.update?.resultFile));
      return {
        version: current,
        // A request is open until its result is there.
        requested: typeof requested?.version === 'string' && (!result.success || result.data.version !== requested.version)
          ? requested.version : null,
        result: result.success ? result.data : null,
      };
    },
  );

  app.post(
    '/api/controller/update',
    {
      config: { access: ['owner'], sessionOnly: true },
      schema: { body: z.strictObject({ version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/, 'enter a version like 1.2.3') }), response: { 202: z.object({ requested: z.string() }) } },
    },
    async (req, reply) => {
      const { update } = deps;
      if (!update) throw new ConflictError('This controller was not installed with install.sh. Update it the way it was installed');
      const { version } = req.body;
      if (!isNewerVersion(version, current)) throw new HttpError(422, 'not_newer', `${version} is not newer than ${current}`);
      change(req, { action: 'controller.update', target: version }, () => {
        // The path unit starts the root updater when the file changes. A rename makes it whole at once.
        const temporary = `${update.requestFile}.new`;
        writeFileSync(temporary, JSON.stringify({ version, by: actorOf(req).email }), { mode: 0o600 });
        renameSync(temporary, update.requestFile);
      });
      return reply.code(202).send({ requested: version });
    },
  );

  app.get(
    '/api/operations/:id/events',
    {
      config: { access: ANY_ROLE }, logLevel: POLLED,
      schema: { params: z.object({ id: z.string().max(100) }), response: { 200: z.object({ events: z.array(Event) }) } },
    },
    async (req) => {
      operations.get(req.params.id);
      return { events: operations.events(req.params.id) };
    },
  );

  app.get(
    '/api/events',
    {
      config: { access: ANY_ROLE },
      schema: {
        querystring: z.object({ contains: z.string().max(100).default(''), cluster: z.string().max(32).optional() }),
        response: {
          200: z.object({
            events: z.array(Event.extend({ operationId: z.string(), type: z.string(), cluster: z.string().nullable() })),
          }),
        },
      },
    },
    async (req) => {
      const clusterId = req.query.cluster === undefined ? undefined : clusters.getByName(req.query.cluster).id;
      const found = operations.searchEvents({ contains: req.query.contains, limit: 200, ...(clusterId !== undefined && { clusterId }) });
      return { events: found.map(({ clusterId: id, ...e }) => ({ ...e, cluster: clusters.nameOf(id) })) };
    },
  );

  app.get(
    '/api/clusters/:name/logs',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName,
        querystring: z.object({
          member: z.string().regex(/^n\d{1,3}$/, 'choose a server'), service: z.enum(['mongod', 'pbm-agent']),
          contains: z.string().max(100).default(''), minutes: z.coerce.number().int().min(1).max(10_080).default(60),
          lines: z.coerce.number().int().min(1).max(2000).default(200),
        }),
        response: { 200: z.object({ lines: z.array(z.string()), truncated: z.boolean() }) },
      },
    },
    async (req) => {
      const c = ready(req.params.name);
      const { member, ...query } = req.query;
      const record = clusters.members(c.id).find((n) => nameOfNumber(n.number) === member);
      if (!record) throw new NotFoundError('This server is not part of the database');
      try {
        return await readLogs(clusterDeps, record.id, query);
      } catch (error) {
        throw new HttpError(502, 'server_failed', `The server did not answer: ${safeText(error instanceof Error ? error.message : String(error))}`, { cause: error });
      }
    },
  );

  app.put(
    '/api/clusters/:name/maintenance',
    { config: { access: CHANGE }, schema: { params: ByName, body: MaintenanceBody, response: { 200: z.object({ saved: z.boolean() }) } } },
    async (req) => {
      const c = ready(req.params.name);
      const { notBefore, allowDowntime, ...rest } = req.body;
      const old = clusters.maintenance(c.id);
      // A short outage of the database is a business decision.
      if (allowDowntime && !old?.allowDowntime && actorOf(req).role !== 'owner') {
        throw new HttpError(403, 'forbidden', 'Only an owner can allow an update that stops the database for some seconds');
      }
      change(req, { action: 'cluster.maintenance', target: c.name }, () => clusters.setMaintenance({
        clusterId: c.id, ...rest, allowDowntime, notBefore: notBefore === null ? null : Date.parse(notBefore), lastRunAt: old?.lastRunAt ?? null,
      }));
      return { saved: true };
    },
  );

  app.post(
    '/api/clusters/:name/update',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName,
        body: z.strictObject({ version: z.string().max(40), acceptDowntime: z.boolean().default(false) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const voters = monitor.health(c.id).members.filter((m) => m.votes).length;
      if (clusters.members(c.id).length < 3 || voters < 3) {
        if (!req.body.acceptDowntime) {
          throw new HttpError(422, 'not_confirmed', 'With fewer than three voting servers, the update stops the database for some seconds. Confirm that you accept this');
        }
      }
      if (updateFor(c.version) === null && req.body.version !== c.version) throw new ConflictError(`${c.version} is the newest tested version`);
      const operationId = change(req, { action: 'cluster.update', target: `${c.name} ${req.body.version}` }, () =>
        planUpdate(clusterDeps, c.id, req.body.version, actorOf(req).email));
      worker.wake();
      return reply.code(202).header('location', `/api/operations/${operationId}`).send({ operationId });
    },
  );
}
