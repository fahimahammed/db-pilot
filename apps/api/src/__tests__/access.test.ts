import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestApp, testApp } from '../testing.ts';

/**
 * Who may call each route: - nobody signed in, p pending, v viewer, o operator, O owner,
 * and the same three roles with an API token: tv, to, tO.
 * A new route fails this test until someone decides who may call it.
 */
const ALLOWED: Record<string, string> = {
  'GET /api/health': '- p v o O tv to tO',
  'GET /api/state': '- p v o O tv to tO',
  'GET /api/operations': 'v o O tv to tO',
  'GET /api/operations/:id': 'v o O tv to tO',
  'POST /api/setup': '- p v o O tv to tO',
  'POST /api/session': '- p v o O tv to tO',
  'POST /api/invites/accept': '- p v o O tv to tO',
  'POST /api/2fa/enroll': 'p',
  'POST /api/2fa/confirm': 'p',
  'POST /api/session/2fa': 'p',
  'GET /api/session': 'v o O tv to tO',
  'DELETE /api/session': 'v o O',
  'POST /api/me/password': 'v o O',
  'GET /api/users': 'O',
  'POST /api/users': 'O',
  'PATCH /api/users/:id': 'O',
  'DELETE /api/users/:id': 'O',
  'POST /api/users/:id/reset': 'O',
  'GET /api/tokens': 'v o O',
  'POST /api/tokens': 'v o O',
  'DELETE /api/tokens/:id': 'v o O',
  'GET /api/audit': 'o O to tO',
  'POST /api/recovery-key': 'O',
  'GET /api/servers': 'v o O tv to tO',
  'POST /api/servers': 'O tO',
  'PATCH /api/servers/:name': 'O tO',
  'POST /api/servers/scan': 'O tO',
  'POST /api/servers/:name/check': 'o O to tO',
  'GET /api/clusters': 'v o O tv to tO',
  'GET /api/alerts': 'v o O tv to tO',
  'GET /api/controller': 'O tO',
  'POST /api/controller/update': 'O',
  'PUT /api/alerts/mail': 'O tO',
  'POST /api/alerts/mail/test': 'O tO',
  'PUT /api/alerts/heartbeat': 'O tO',
  'DELETE /api/alerts/heartbeat': 'O tO',
  'GET /api/operations/:id/events': 'v o O tv to tO',
  'GET /api/events': 'v o O tv to tO',
  'GET /api/clusters/:name/logs': 'o O to tO',
  'PUT /api/clusters/:name/maintenance': 'o O to tO',
  'POST /api/clusters/:name/update': 'o O to tO',
  'POST /api/clusters': 'o O to tO',
  'GET /api/clusters/:name': 'v o O tv to tO',
  'DELETE /api/clusters/:name': 'O tO',
  'GET /api/clusters/:name/ca.pem': 'v o O tv to tO',
  'POST /api/clusters/:name/users': 'o O to tO',
  'POST /api/clusters/:name/users/:username/password': 'o O to tO',
  'DELETE /api/clusters/:name/users/:username': 'o O to tO',
  'POST /api/clusters/:name/access': 'o O to tO',
  'DELETE /api/clusters/:name/access/:id': 'o O to tO',
  'POST /api/clusters/:name/connections': 'o O to tO',
  'POST /api/clusters/:name/certificate': 'o O to tO',
  'POST /api/clusters/:name/firewall-test': 'o O to tO',
  'POST /api/clusters/:name/dns': 'o O to tO',
  'POST /api/clusters/:name/members': 'o O to tO',
  'POST /api/clusters/:name/members/:member/replace': 'o O to tO',
  'DELETE /api/clusters/:name/members/:member': 'o O to tO',
  'POST /api/clusters/:name/switchover': 'o O to tO',
  'POST /api/clusters/:name/recover': 'O tO',
  'POST /api/servers/:name/reset': 'O tO',
  'POST /api/clusters/:name/imports': 'o O to tO',
  'GET /api/imports': 'o O to tO',
  'GET /api/dns': 'v o O tv to tO',
  'POST /api/dns': 'O tO',
  'GET /api/backups': 'v o O tv to tO',
  'GET /api/backups/:id': 'v o O tv to tO',
  'POST /api/backups/:id/restore': 'o O to tO',
  'POST /api/clusters/:name/backups': 'o O to tO',
  'PATCH /api/clusters/:name/backups': 'O tO',
  'POST /api/clusters/:name/backups/setup': 'O tO',
  'PATCH /api/clusters/:name/backups/:backup': 'O tO',
  'GET /api/controller-backup': 'O tO',
  'POST /api/controller-backup': 'O',
  'POST /api/controller-backup/run': 'O tO',
  'POST /api/operations/:id/resume': 'o O to tO',
  'GET /api/openapi.json': 'v o O tv to tO',
};
const ACTORS = ['-', 'p', 'v', 'o', 'O', 'tv', 'to', 'tO'];

let t: TestApp;
const routes: string[] = [];
beforeAll(async () => {
  t = await testApp({ onRoute: (method, url) => routes.push(`${method} ${url}`) });
});
afterAll(() => t.close());

test('every route has a decision here', () =>
  expect(routes.sort()).toEqual(Object.keys(ALLOWED).sort()));

const cases = Object.entries(ALLOWED).flatMap(([route, allowed]) =>
  ACTORS.map((actor) => [route, actor, allowed.split(' ').includes(actor)] as const));

let count = 0;
test.each(cases)('%s as %s: %s', async (route, actor, allowed) => {
  const role = { v: 'viewer', o: 'operator', O: 'owner', p: 'viewer' }[actor.at(-1) ?? ''] ?? 'viewer';
  const user = t.user(role as 'viewer', `u${count++}@example.com`);
  const cookie = actor === 'p'
    ? t.access.createSession(user.id, 'pending', t.clock.now, 60_000)
    : actor.length === 1 && actor !== '-' ? user.cookie : undefined;
  const token = actor.startsWith('t') ? user.token : undefined;
  const before = t.audit.list({ limit: 1 })[0]?.id ?? 0;
  const [method = '', url = ''] = route.split(' ');
  const response = await t.call(method as 'GET', url.replaceAll(/:\w+/g, 'nope'), { cookie, token });
  // The bodies are empty on purpose. Anything other than 401 and 403 means: let through.
  if (allowed) expect([401, 403]).not.toContain(response.status);
  else expect(response.status).toBe(actor === '-' || (actor === 'p') ? 401 : 403);
  const refusedRole = !allowed && actor !== '-' && actor !== 'p' && ALLOWED[route] !== 'p';
  const event = t.audit.list({ limit: 1 })[0];
  if (refusedRole) expect(event).toMatchObject({ actor: user.email, action: route, result: 'refused' });
  else expect(event?.result === 'refused' && event.id > before).toBe(false);
});
