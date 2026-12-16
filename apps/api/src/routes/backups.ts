import { BACKUP_NAME } from '@dbpilot/backup';
import {
  activateControllerStorage, checkStorage, type NewStorage, planBackupSetup, planRestore, saveControllerStorage,
} from '@dbpilot/cluster';
import { ConflictError, NotFoundError, safeText } from '@dbpilot/core';
import { type BackupSettings, BackupStore, ClusterStore, CONTROLLER, ServerStore } from '@dbpilot/store';
import { z } from 'zod';
import { actorOf, ANY_ROLE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';
import { HttpError } from '../http-error.ts';
import { ByName, CHANGE, ClusterName, type ClusterServices, type ClusterTools, Connections, IPv4, Started } from './clusters.ts';
import { POLLED } from './operations.ts';

const CONTROLLER_DAYS = 30;
const Retention = z.int().min(1).max(365);
const StartMinute = z.int().min(0).max(1439);
const Key = z.string().regex(/^[!-~]{1,256}$/, 'enter the key without spaces');
const Storage = {
  endpoint: z.string().min(1).max(300),
  region: z.string().regex(/^[a-z0-9-]{1,40}$/, 'use small letters, numbers and "-"').default('auto'),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'enter the name of the bucket'),
  accessKeyId: Key,
  secretAccessKey: Key,
  /** Needed for Cloudflare R2. */
  token: z.string().regex(/^[\w-]{20,200}$/, 'enter the API token').nullable().default(null),
};
const ById = z.object({ id: z.string().max(64) });
const Ranges = z.array(z.object({ from: z.number(), to: z.number() }));

const Summary = z.object({
  id: z.string(), name: z.string(), isDeleted: z.boolean(), state: z.enum(['saving', 'ready']),
  /** The newest second that can be restored, or null when none is known. */
  to: z.number().nullable(), problem: z.string().nullable(),
  /** When a restore last ended with checked data. */
  lastProof: z.number().nullable(),
});
const Detail = Summary.extend({
  kind: z.enum(['r2', 's3']), endpoint: z.string(), region: z.string(), bucket: z.string(), prefix: z.string(),
  accessKeyId: z.string(), isProtected: z.boolean(), retentionDays: z.number(), startMinute: z.number(),
  /** When the storage was last read. Ranges, gaps and backups are from then. */
  at: z.number().nullable(), ranges: Ranges, gaps: Ranges, problems: z.array(z.string()),
  version: z.string(),
  backups: z.array(z.object({
    name: z.string(), status: z.enum(['done', 'error', 'broken']), lastWrite: z.number(), size: z.number(),
    uncompressed: z.number(), label: z.string(), keep: z.boolean(), requestedBy: z.string(),
  })),
  restores: z.array(z.object({
    id: z.string(), target: z.string().nullable(), wanted: z.string(), isDrill: z.boolean(), startedAt: z.number(),
    /** How long it took, or null when it did not end with checked data. */
    seconds: z.number().nullable(),
    report: z.object({
      collections: z.number(), documents: z.number(), indexes: z.number(), users: z.number(), marker: z.string().nullable(),
    }).nullable(),
  })),
});
const ControllerState = z.object({
  bucket: z.string().nullable(), endpoint: z.string().nullable(), isProtected: z.boolean(), hasRecoveryKey: z.boolean(),
  lastAt: z.number().nullable(), problem: z.string().nullable(), serversWithKeyFiles: z.array(z.string()),
});

export function backupRoutes(app: App, deps: RouteDeps, { deps: clusterDeps, worker, monitor }: ClusterServices, tools: ClusterTools): void {
  const { change, db, keys } = deps;
  const clusters = new ClusterStore(db);
  const store = new BackupStore(db);
  const { ready, start, freeServer } = tools;

  /** The storage belongs to somebody else, so its answer is an error of the request, with a reason. */
  const tested = (input: NewStorage): Promise<NewStorage> =>
    checkStorage(clusterDeps, input).catch((cause: unknown) => {
      throw new HttpError(422, 'storage_failed', safeText(cause instanceof Error ? cause.message : String(cause)), { cause });
    });

  const readySettings = (clusterId: string): BackupSettings => {
    const settings = store.settings(clusterId);
    if (settings?.state !== 'ready') throw new ConflictError('Set up backups for this database first');
    return settings;
  };

  const summary = (settings: BackupSettings) => {
    const cluster = clusters.get(settings.ownerId);
    const view = monitor.backups.view(cluster.id);
    return {
      id: cluster.id, name: cluster.name, isDeleted: cluster.status === 'deleted', state: settings.state,
      to: view?.ranges.at(-1)?.to ?? null, problem: view?.problems[0] ?? null, lastProof: store.lastProof(cluster.id),
    };
  };

  app.get(
    '/api/backups',
    {
      config: { access: ANY_ROLE }, logLevel: POLLED,
      schema: { response: { 200: z.object({ databases: z.array(Summary) }) } },
    },
    async () => ({ databases: store.allSettings().filter((s) => s.ownerId !== CONTROLLER).map(summary) }),
  );

  app.get(
    '/api/backups/:id',
    { config: { access: ANY_ROLE }, logLevel: POLLED, schema: { params: ById, response: { 200: Detail } } },
    async (req) => {
      const { version, id } = clusters.get(req.params.id);
      const view = await monitor.backups.fresh(id);
      const settings = store.settings(id);
      if (!settings) throw new NotFoundError('This database has no backups');
      const notes = new Map(store.backups(id).map((b) => [b.name, b]));
      return {
        ...settings, ...view, ...summary(settings), version,
        backups: view.backups.toReversed().map((b) => {
          const { label = '', keep = false, requestedBy = '' } = notes.get(b.name) ?? {};
          return { ...b, lastWrite: b.lastWrite.t, label, keep, requestedBy };
        }),
        restores: store.restores(id).map((r) => ({
          ...r, target: clusters.nameOf(r.targetId),
          seconds: r.finishedAt === null ? null : Math.round((r.finishedAt - r.startedAt) / 1000),
          report: r.report as z.infer<typeof Detail>['restores'][number]['report'],
        })),
      };
    },
  );

  app.post(
    '/api/clusters/:name/backups/setup',
    {
      config: { access: ['owner'] },
      schema: {
        params: ByName,
        body: z.strictObject({ ...Storage, retentionDays: Retention.default(7), startMinute: StartMinute.default(120) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      const input = await tested(req.body);
      const operationId = change(req, { action: 'cluster.backup-setup', target: c.name }, () =>
        planBackupSetup(clusterDeps, c.id, input, actorOf(req).email));
      worker.wake();
      return reply.code(202).header('location', `/api/operations/${operationId}`).send({ operationId });
    },
  );

  app.patch(
    '/api/clusters/:name/backups',
    {
      config: { access: ['owner'] },
      schema: {
        params: ByName, body: z.strictObject({ retentionDays: Retention, startMinute: StartMinute }), response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      readySettings(c.id);
      return {
        operationId: start(req, reply, c, 'backup-settings', `${c.name}: keep ${req.body.retentionDays} days`, () => {
          store.setSchedule(c.id, req.body);
          return undefined;
        }),
      };
    },
  );

  app.post(
    '/api/clusters/:name/backups',
    {
      config: { access: CHANGE },
      schema: {
        params: ByName, body: z.strictObject({ label: z.string().max(100).default(''), keep: z.boolean().default(false) }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      readySettings(c.id);
      const params = { label: safeText(req.body.label), keep: req.body.keep };
      return { operationId: start(req, reply, c, 'backup', c.name, () => ({ params })) };
    },
  );

  app.patch(
    '/api/clusters/:name/backups/:backup',
    {
      config: { access: ['owner'] },
      schema: {
        params: ByName.extend({ backup: z.string().regex(BACKUP_NAME) }), body: z.strictObject({ keep: z.boolean() }),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const c = ready(req.params.name);
      readySettings(c.id);
      const { backup } = req.params;
      const { backups } = await monitor.backups.fresh(c.id);
      if (!backups.some((b) => b.name === backup && b.status === 'done')) throw new NotFoundError('This backup does not exist');
      const target = `${c.name}: ${req.body.keep ? 'keep' : 'do not keep'} ${backup}`;
      return {
        operationId: start(req, reply, c, 'backup-settings', target, () => {
          store.setKeep(c.id, backup, req.body.keep);
          return undefined;
        }),
      };
    },
  );

  app.post(
    '/api/backups/:id/restore',
    {
      config: { access: CHANGE },
      schema: {
        params: ById,
        body: z.strictObject({
          name: ClusterName, server: z.string().max(32), address: IPv4, publicAddress: IPv4.optional(),
          maxConnections: Connections.default(1000),
          time: z.iso.datetime({ precision: 0, error: 'enter a time in UTC, such as 2026-12-16T02:00:00Z' }).optional(),
          backup: z.string().regex(BACKUP_NAME, 'choose a backup from the list').optional(),
          isDrill: z.boolean().default(false),
        }).refine((b) => (b.time === undefined) !== (b.backup === undefined), 'choose a time or a backup'),
        response: { 202: Started },
      },
    },
    async (req, reply) => {
      const source = clusters.get(req.params.id);
      const { name, server, address, publicAddress = address, maxConnections, time, backup, isDrill } = req.body;
      const { error, ranges, backups } = await monitor.backups.fresh(source.id);
      // When the storage gives no answer, the operation waits for it and checks the same.
      if (error === null) {
        const seconds = time === undefined ? 0 : Date.parse(time) / 1000;
        const found = time === undefined
          ? backups.some((b) => b.name === backup && b.status === 'done')
          : ranges.some((r) => seconds >= r.from && seconds <= r.to);
        if (!found) throw new HttpError(422, 'not_restorable', 'This cannot be restored. Choose a time inside the window, or a complete backup');
      }
      const serverId = freeServer(server);
      const target = `${source.name} ${time ?? backup} → ${name}`;
      const { operationId } = change(req, { action: isDrill ? 'cluster.drill' : 'cluster.restore', target }, () =>
        planRestore(clusterDeps, {
          name, serverId, address, publicAddress, maxConnections, sourceId: source.id, isDrill,
          ...(time !== undefined && { time: time.slice(0, 19) }), ...(backup !== undefined && { backup }),
        }, actorOf(req).email));
      worker.wake();
      return reply.code(202).header('location', `/api/operations/${operationId}`).send({ operationId });
    },
  );

  const controllerState = () => {
    const settings = store.settings(CONTROLLER);
    const { lastAt, problem } = monitor.controllerBackup.state();
    const notActive = settings?.state === 'saving' ? 'The storage is not in use yet. Save it again' : null;
    return {
      bucket: settings?.bucket ?? null, endpoint: settings?.endpoint ?? null, isProtected: settings?.isProtected ?? false,
      hasRecoveryKey: keys.hasRecoveryKey(), lastAt, problem: problem ?? notActive,
      serversWithKeyFiles: new ServerStore(db).list().filter((s) => s.keyPath !== null).map((s) => s.name),
    };
  };

  app.get(
    '/api/controller-backup',
    { config: { access: ['owner'] }, logLevel: POLLED, schema: { response: { 200: ControllerState } } },
    async () => controllerState(),
  );

  app.post(
    '/api/controller-backup',
    // Whoever sets this storage gets a copy of every secret, so an API token is not enough.
    { config: { access: ['owner'], sessionOnly: true }, schema: { body: z.strictObject(Storage), response: { 200: ControllerState } } },
    async (req) => {
      if (!keys.hasRecoveryKey()) throw new ConflictError('Create a recovery key first. Without it, nobody could open the backup');
      const input = await tested({ ...req.body, retentionDays: CONTROLLER_DAYS, startMinute: 0 });
      change(req, { action: 'controller_backup.save', target: input.bucket }, () => saveControllerStorage(clusterDeps, input));
      await activateControllerStorage(clusterDeps).catch((cause: unknown) => {
        throw new HttpError(422, 'storage_failed', safeText(cause instanceof Error ? cause.message : String(cause)), { cause });
      });
      await monitor.controllerBackup.run();
      return controllerState();
    },
  );

  app.post(
    '/api/controller-backup/run',
    { config: { access: ['owner'] }, schema: { response: { 200: ControllerState } } },
    async (req) => {
      if (store.settings(CONTROLLER)?.state !== 'ready') throw new ConflictError('Save the storage for this backup first');
      change(req, { action: 'controller_backup.run' }, () => undefined);
      await monitor.controllerBackup.run();
      return controllerState();
    },
  );
}
