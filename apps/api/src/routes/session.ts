import { createHash, timingSafeEqual } from 'node:crypto';
import { ROLES } from '@dbpilot/core';
import { AccessStore } from '@dbpilot/store';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorOf, ANY_ROLE, SESSION_COOKIE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { matchTotp, newTotpSecret, otpauthUrl } from '../auth/totp.ts';
import { HttpError } from '../http-error.ts';
import { POLLED } from './operations.ts';

const MINUTE = 60_000;
const FULL_SESSION_MS = 12 * 60 * MINUTE;
const PENDING_SESSION_MS = 10 * MINUTE;
const WINDOW_MS = 15 * MINUTE;
const LIMITS = { passwordPerEmailAndAddress: 5, attemptsPerAddress: 20, codesPerUser: 10 };

export const Email = z.email().max(254);
const NewPassword = z.string().min(12, 'use at least 12 characters').max(200);
const AnyPassword = z.string().min(1).max(200);
const Code = z.string().min(1).max(100);
const NextStep = z.object({ next: z.enum(['enroll_2fa', 'verify_2fa']) });
const Nothing = z.undefined();

export function sessionRoutes(app: App, deps: RouteDeps): void {
  const { access, audit, change, keys, now } = deps;

  const setCookie = (reply: FastifyReply, token: string, ttlMs: number): void => {
    reply.setCookie(SESSION_COOKIE, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: deps.publicUrl?.protocol === 'https:',
      maxAge: ttlMs / 1000,
    });
  };
  const startPending = (userId: string): string =>
    access.createSession(userId, 'pending', now(), PENDING_SESSION_MS);
  const startFull = (userId: string): string =>
    access.createSession(userId, 'full', now(), FULL_SESSION_MS);

  /** Counts an attempt. Call `passed` when it turns out to be right. */
  const limit = (key: string, max: number): { passed(): void } => {
    if (access.countFailures(key, now() - WINDOW_MS) >= max) {
      throw new HttpError(429, 'too_many_attempts', 'Too many attempts. Try again in 15 minutes');
    }
    const id = access.addFailure(key, now());
    return { passed: () => access.removeFailure(id) };
  };
  const limitAddress = (req: FastifyRequest) => limit(`ip:${req.ip}`, LIMITS.attemptsPerAddress);

  const refused = (
    req: FastifyRequest,
    action: string,
    message: string,
    user?: { id: string; email: string },
  ): HttpError => {
    // What was typed is not recorded: people sometimes type a password into the email field.
    const actor = user?.email ?? 'unknown';
    audit.record({ actor, actorId: user?.id, ip: req.ip, action, result: 'refused' });
    return new HttpError(401, 'refused', message);
  };

  app.post(
    '/api/setup',
    {
      config: { access: 'public' },
      schema: {
        body: z.strictObject({ setupCode: Code, email: Email, password: NewPassword }),
        response: { 200: NextStep },
      },
    },
    async (req, reply) => {
      const { setupCode, email, password } = req.body;
      if (access.hasUsers() || deps.setupCode === null) {
        throw new HttpError(409, 'already_set_up', 'dbpilot is already set up. Sign in');
      }
      const attempt = limitAddress(req);
      if (!sameText(setupCode, deps.setupCode)) {
        throw refused(req, 'setup', 'This setup code is not right');
      }
      attempt.passed();
      const passwordHash = await hashPassword(password);
      const token = change(req, { action: 'setup', actor: { email } }, () =>
        startPending(access.createFirstOwner({ email, passwordHash }).id),
      );
      setCookie(reply, token, PENDING_SESSION_MS);
      return { next: 'enroll_2fa' as const };
    },
  );

  app.post(
    '/api/session',
    {
      config: { access: 'public' },
      schema: {
        body: z.strictObject({ email: Email, password: AnyPassword }),
        response: { 200: NextStep },
      },
    },
    async (req, reply) => {
      const { email, password } = req.body;
      const emailKey = `password:${email.toLowerCase()}|${req.ip}`;
      const byAddress = limitAddress(req);
      limit(emailKey, LIMITS.passwordPerEmailAndAddress);
      const user = access.findByEmail(email);
      if (!(await verifyPassword(password, user?.passwordHash ?? null)) || !user) {
        throw refused(req, 'session.create', 'The email or password is not right', user);
      }
      const session = change(req, { action: 'session.password', actor: user }, () => {
        // The account may have been reset or removed while the password was checked.
        const current = access.findByEmail(email);
        if (current?.id !== user.id || current.passwordHash !== user.passwordHash) {
          throw new HttpError(401, 'refused', 'This account just changed. Sign in again');
        }
        access.clearFailures(emailKey);
        return { token: startPending(user.id), enrolled: current.totpConfirmed };
      });
      byAddress.passed();
      setCookie(reply, session.token, PENDING_SESSION_MS);
      return { next: session.enrolled ? ('verify_2fa' as const) : ('enroll_2fa' as const) };
    },
  );

  app.post(
    '/api/invites/accept',
    {
      config: { access: 'public' },
      schema: {
        body: z.strictObject({ code: Code, password: NewPassword }),
        response: { 200: NextStep },
      },
    },
    async (req, reply) => {
      const attempt = limitAddress(req);
      const passwordHash = await hashPassword(req.body.password);
      const notValid = 'This invite code is not right, or it is too old';
      const userId = access.findInvite(req.body.code, now());
      if (userId === undefined) throw refused(req, 'invite.accept', notValid);
      const { id, email } = access.getUser(userId);
      const token = change(req, { action: 'invite.accept', actor: { id, email } }, () => {
        if (!access.useInvite(req.body.code, now())) throw new HttpError(401, 'refused', notValid);
        access.setPassword(id, passwordHash);
        return startPending(id);
      });
      attempt.passed();
      setCookie(reply, token, PENDING_SESSION_MS);
      return { next: 'enroll_2fa' as const };
    },
  );

  const notYetEnrolled = (userId: string) => {
    const user = access.getCredentials(userId);
    if (user.totpConfirmed) throw new HttpError(409, 'already_enrolled', '2FA is already set up');
    return user;
  };
  const totpContext = (userId: string): string => `user:${userId}:totp`;
  const codesKeyOf = (userId: string): string => AccessStore.codeFailureKey(userId);

  app.post(
    '/api/2fa/enroll',
    {
      config: { access: 'pending' },
      schema: { response: { 200: z.object({ secret: z.string(), otpauthUrl: z.string() }) } },
    },
    async (req) => {
      const { id, email } = notYetEnrolled(actorOf(req).id);
      const secret = newTotpSecret();
      access.setTotpSecret(id, keys.seal(secret, totpContext(id)));
      return { secret, otpauthUrl: otpauthUrl(email, secret) };
    },
  );

  app.post(
    '/api/2fa/confirm',
    {
      config: { access: 'pending' },
      schema: {
        body: z.strictObject({ code: Code }),
        response: { 200: z.object({ backupCodes: z.array(z.string()) }) },
      },
    },
    async (req, reply) => {
      const user = notYetEnrolled(actorOf(req).id);
      if (!user.totpSealed) throw new HttpError(409, 'not_enrolled', 'Start the 2FA setup first');
      const codesKey = codesKeyOf(user.id);
      limit(codesKey, LIMITS.codesPerUser);
      const secret = keys.unseal(user.totpSealed, totpContext(user.id));
      const step = matchTotp(secret, req.body.code.trim(), now(), user.totpLastStep);
      if (step === null) throw refused(req, '2fa.confirm', 'This code is not right', user);
      const result = change(req, { action: '2fa.confirm' }, () => {
        access.clearFailures(codesKey);
        access.confirmTotp(user.id, step);
        access.endSessions(user.id);
        return { backupCodes: access.createBackupCodes(user.id), token: startFull(user.id) };
      });
      setCookie(reply, result.token, FULL_SESSION_MS);
      return { backupCodes: result.backupCodes };
    },
  );

  app.post(
    '/api/session/2fa',
    {
      config: { access: 'pending' },
      schema: { body: z.strictObject({ code: Code }), response: { 204: Nothing } },
    },
    async (req, reply) => {
      const user = access.getCredentials(actorOf(req).id);
      if (!user.totpConfirmed || !user.totpSealed) {
        throw new HttpError(409, 'not_enrolled', 'Set up 2FA first');
      }
      const codesKey = codesKeyOf(user.id);
      limit(codesKey, LIMITS.codesPerUser);
      const secret = keys.unseal(user.totpSealed, totpContext(user.id));
      const step = matchTotp(secret, req.body.code.trim(), now(), user.totpLastStep);
      const accepted =
        step === null
          ? access.useBackupCode(user.id, req.body.code)
          : access.useTotpStep(user.id, step);
      if (!accepted) throw refused(req, 'session.2fa', 'This code is not right', user);
      const action = step === null ? 'session.create with backup code' : 'session.create';
      const token = change(req, { action }, () => {
        access.clearFailures(codesKey);
        if (req.sessionToken) access.endSession(req.sessionToken);
        return startFull(user.id);
      });
      setCookie(reply, token, FULL_SESSION_MS);
      return reply.code(204).send();
    },
  );

  app.get(
    '/api/state',
    {
      config: { access: 'public' },
      logLevel: POLLED,
      schema: {
        response: {
          200: z.object({
            step: z.enum(['setup', 'signed_out', 'enroll_2fa', 'verify_2fa', 'signed_in']),
            user: z.object({ email: z.string(), role: z.enum(ROLES) }).nullable(),
            /** Only an Owner learns this. */
            hasRecoveryKey: z.boolean().nullable(),
          }),
        },
      },
    },
    async (req) => {
      const token = req.cookies[SESSION_COOKIE];
      const session = token === undefined ? undefined : access.findSession(token, now());
      if (!session) {
        const step = access.hasUsers() ? ('signed_out' as const) : ('setup' as const);
        return { step, user: null, hasRecoveryKey: null };
      }
      const { user, level } = session;
      if (level === 'full') {
        const hasRecoveryKey = user.role === 'owner' ? keys.hasRecoveryKey() : null;
        return { step: 'signed_in' as const, user, hasRecoveryKey };
      }
      const { totpConfirmed } = access.getCredentials(user.id);
      const step = totpConfirmed ? ('verify_2fa' as const) : ('enroll_2fa' as const);
      return { step, user, hasRecoveryKey: null };
    },
  );

  app.get(
    '/api/session',
    {
      config: { access: ANY_ROLE },
      schema: {
        response: { 200: z.object({ id: z.string(), email: z.string(), role: z.enum(ROLES) }) },
      },
    },
    async (req) => actorOf(req),
  );

  app.delete(
    '/api/session',
    { config: { access: ANY_ROLE, sessionOnly: true }, schema: { response: { 204: Nothing } } },
    async (req, reply) => {
      change(req, { action: 'session.end' }, () => {
        if (req.sessionToken) access.endSession(req.sessionToken);
      });
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return reply.code(204).send();
    },
  );

  app.post(
    '/api/me/password',
    {
      config: { access: ANY_ROLE, sessionOnly: true },
      schema: {
        body: z.strictObject({ currentPassword: AnyPassword, newPassword: NewPassword }),
        response: { 204: Nothing },
      },
    },
    async (req, reply) => {
      const user = access.getCredentials(actorOf(req).id);
      const key = `password:${user.email.toLowerCase()}|${req.ip}`;
      limit(key, LIMITS.passwordPerEmailAndAddress);
      if (!(await verifyPassword(req.body.currentPassword, user.passwordHash))) {
        throw refused(req, 'password.change', 'The current password is not right', user);
      }
      const passwordHash = await hashPassword(req.body.newPassword);
      const token = change(req, { action: 'password.change' }, () => {
        access.clearFailures(key);
        access.setPassword(user.id, passwordHash);
        access.endSessions(user.id);
        return startFull(user.id);
      });
      setCookie(reply, token, FULL_SESSION_MS);
      return reply.code(204).send();
    },
  );
}

function sameText(a: string, b: string): boolean {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(a), hash(b));
}
