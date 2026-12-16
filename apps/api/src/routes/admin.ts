import { ConflictError, ROLES } from '@dbpilot/core';
import { z } from 'zod';
import { actorOf, ANY_ROLE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';
import { Email } from './session.ts';

const DAY = 24 * 3_600_000;
export const INVITE_MS = 7 * DAY;

const RoleName = z.enum(ROLES);
const IdParams = z.object({ id: z.string().max(100) });
const Nothing = z.undefined();
const UserView = z.object({
  id: z.string(), email: z.string(), role: RoleName, ready: z.boolean(), createdAt: z.string(),
});
const TokenView = z.object({
  id: z.string(), email: z.string(), name: z.string(), role: RoleName,
  createdAt: z.string(), expiresAt: z.string(), lastUsedAt: z.string().nullable(),
});
const AuditView = z.object({
  id: z.number(), at: z.string(), actor: z.string(), actorId: z.string().nullable(),
  tokenId: z.string().nullable(), ip: z.string().nullable(), action: z.string(),
  target: z.string().nullable(), result: z.string(),
});

/** Users, API tokens, the audit log and the recovery key. */
export function adminRoutes(app: App, deps: RouteDeps): void {
  const { access, audit, change, keys, now } = deps;
  // A stolen token must not be able to create more access.
  const ownerOnly = { access: ['owner'], sessionOnly: true } as const;
  const ownSession = { access: ANY_ROLE, sessionOnly: true } as const;

  app.get(
    '/api/users',
    { config: ownerOnly, schema: { response: { 200: z.object({ users: z.array(UserView) }) } } },
    async () => ({ users: access.listUsers() }),
  );

  app.post(
    '/api/users',
    {
      config: ownerOnly,
      schema: {
        body: z.strictObject({ email: Email, role: RoleName }),
        response: { 201: z.object({ user: UserView, inviteCode: z.string() }) },
      },
    },
    async (req, reply) => {
      const created = change(req, { action: 'user.create', target: req.body.email }, () => {
        const user = access.createUser(req.body);
        return { user, inviteCode: access.createInvite(user.id, now(), INVITE_MS) };
      });
      return reply.code(201).send(created);
    },
  );

  app.patch(
    '/api/users/:id',
    {
      config: ownerOnly,
      schema: { params: IdParams, body: z.strictObject({ role: RoleName }), response: { 204: Nothing } },
    },
    async (req, reply) => {
      const { email } = access.getUser(req.params.id);
      const { role } = req.body;
      change(req, { action: `user.set_role ${role}`, target: email }, () =>
        access.setRole(req.params.id, role),
      );
      return reply.code(204).send();
    },
  );

  app.delete(
    '/api/users/:id',
    { config: ownerOnly, schema: { params: IdParams, response: { 204: Nothing } } },
    async (req, reply) => {
      const { email } = access.getUser(req.params.id);
      change(req, { action: 'user.remove', target: email }, () => access.removeUser(req.params.id));
      return reply.code(204).send();
    },
  );

  app.post(
    '/api/users/:id/reset',
    {
      config: ownerOnly,
      schema: { params: IdParams, response: { 200: z.object({ inviteCode: z.string() }) } },
    },
    async (req) => {
      const { id, email } = access.getUser(req.params.id);
      return change(req, { action: 'user.reset', target: email }, () => {
        access.resetUser(id);
        return { inviteCode: access.createInvite(id, now(), INVITE_MS) };
      });
    },
  );

  app.get(
    '/api/tokens',
    { config: ownSession, schema: { response: { 200: z.object({ tokens: z.array(TokenView) }) } } },
    async (req) => {
      const { id, role } = actorOf(req);
      return { tokens: access.listTokens(role === 'owner' ? undefined : id) };
    },
  );

  app.post(
    '/api/tokens',
    {
      config: ownSession,
      schema: {
        body: z.strictObject({
          name: z.string().trim().min(1).max(60),
          role: RoleName,
          expiresInDays: z.int().min(1).max(365),
        }),
        response: { 201: z.object({ id: z.string(), token: z.string() }) },
      },
    },
    async (req, reply) => {
      const { name, role, expiresInDays } = req.body;
      const created = change(req, { action: 'token.create', target: name }, () =>
        access.createToken({ userId: actorOf(req).id, name, role }, now(), expiresInDays * DAY),
      );
      return reply.code(201).send(created);
    },
  );

  app.delete(
    '/api/tokens/:id',
    { config: ownSession, schema: { params: IdParams, response: { 204: Nothing } } },
    async (req, reply) => {
      const { id: userId, role } = actorOf(req);
      const visible = role === 'owner' ? undefined : userId;
      const token = access.listTokens(visible).find((x) => x.id === req.params.id);
      change(req, { action: 'token.remove', target: token?.name }, () =>
        access.removeToken(req.params.id, visible),
      );
      return reply.code(204).send();
    },
  );

  app.get(
    '/api/audit',
    {
      config: { access: ['owner', 'operator'] },
      schema: {
        querystring: z.strictObject({
          before: z.coerce.number().int().positive().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ events: z.array(AuditView) }) },
      },
    },
    async (req) => ({ events: audit.list(req.query) }),
  );

  app.post(
    '/api/recovery-key',
    {
      config: ownerOnly,
      schema: {
        body: z.strictObject({ replace: z.boolean().default(false) }).nullish(),
        response: { 201: z.object({ recoveryKey: z.string() }) },
      },
    },
    async (req, reply) => {
      const recoveryKey = change(req, { action: 'recovery_key.create' }, () => {
        if (keys.hasRecoveryKey() && !req.body?.replace) {
          throw new ConflictError('dbpilot already has a recovery key. A new one makes it useless, so ask to replace it');
        }
        return keys.createRecoveryKey();
      });
      return reply.code(201).send({ recoveryKey });
    },
  );
}
