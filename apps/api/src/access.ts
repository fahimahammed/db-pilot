import { ROLES, type Role } from '@dbpilot/core';
import type { AccessStore, AuditStore } from '@dbpilot/store';
import type { FastifyRequest } from 'fastify';
import { HttpError } from './http-error.ts';

export const SESSION_COOKIE = 'dbpilot_session';

/** `pending` means the password was accepted, but not yet the 2FA code. */
export type Access = 'public' | 'pending' | readonly Role[];
export const ANY_ROLE = ROLES;

export interface Actor {
  id: string;
  email: string;
  role: Role;
  /** Set when an API token was used in place of a browser session. */
  tokenId?: string;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
    /** API tokens are refused. */
    sessionOnly?: boolean;
  }
  interface FastifyRequest {
    actorOrNull: Actor | null;
    sessionToken: string | null;
  }
}

/** The signed-in user. Every route that is not public has one. */
export function actorOf(req: FastifyRequest): Actor {
  if (!req.actorOrNull) throw new HttpError(401, 'not_signed_in', 'Sign in first');
  return req.actorOrNull;
}

/**
 * Finds out who is calling and whether they may call this route. It reads the current state
 * every time, so call it again after waiting for anything: rights can end in between.
 */
export function authorizer(access: AccessStore, audit: AuditStore, now: () => number) {
  return (req: FastifyRequest): void => {
    req.actorOrNull = null;
    req.sessionToken = null;
    const { access: rule = [], sessionOnly = false } = req.routeOptions.config;
    if (req.is404 || rule === 'public') return;

    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const cookie = req.cookies[SESSION_COOKIE];
    let level: 'pending' | 'full' = 'full';
    if (bearer !== undefined) {
      const found = access.findToken(bearer, now());
      if (found) {
        const { id, email } = found.user;
        req.actorOrNull = { id, email, role: found.role, tokenId: found.id };
      }
    } else if (cookie !== undefined) {
      const found = access.findSession(cookie, now());
      if (found) {
        const { id, email, role } = found.user;
        req.actorOrNull = { id, email, role };
        req.sessionToken = cookie;
        level = found.level;
      }
    }

    const actor = actorOf(req);
    if (rule === 'pending') {
      if (actor.tokenId || level !== 'pending') {
        throw new HttpError(403, 'not_pending', 'This step is only for a sign-in that is not finished');
      }
      return;
    }
    if (level === 'pending') throw new HttpError(401, 'needs_2fa', 'Finish signing in with your 2FA code');

    if (!rule.includes(actor.role) || (sessionOnly && actor.tokenId)) {
      audit.record({
        actor: actor.email,
        actorId: actor.id,
        tokenId: actor.tokenId,
        ip: req.ip,
        action: `${req.method} ${req.routeOptions.url}`,
        result: 'refused',
      });
      const message = rule.includes(actor.role)
        ? 'API tokens cannot do this. Sign in with your browser'
        : `Your role (${actor.role}) cannot do this`;
      throw new HttpError(403, 'forbidden', message);
    }
  };
}

/**
 * Accepts only names that really mean this controller. Another website can point its own name at
 * 127.0.0.1 (DNS rebinding), and its page would then look like a page of ours.
 */
export function refuseOtherSites(req: FastifyRequest, publicUrl: URL | null): void {
  const { origin, host = '' } = req.headers;
  const name = host.replace(/:\d+$/, '').toLowerCase();
  if (name !== 'localhost' && name !== '127.0.0.1' && host.toLowerCase() !== publicUrl?.host) {
    throw new HttpError(403, 'unknown_host', 'This address is not configured for dbpilot');
  }
  // Browsers send Origin with every request that changes something. Other programs may leave it out.
  if (req.method === 'GET' || origin === undefined) return;
  if (!URL.canParse(origin) || new URL(origin).host !== host.toLowerCase()) {
    throw new HttpError(403, 'other_site', 'This request came from another website');
  }
}
