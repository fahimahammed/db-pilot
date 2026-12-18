import { mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { FakeBucket } from '@dbpilot/backup/testing';
import { FakeServer } from '@dbpilot/cluster/testing';
import type { Role } from '@dbpilot/core';
import { AccessStore, AuditStore, openDatabase, ServerStore, SqliteOperationStore } from '@dbpilot/store';
import { test as base, expect, type Page } from '@playwright/test';
import ssh2 from 'ssh2';
import { type Controller, startController } from '../../api/src/controller.ts';

export { expect };
const HOUR = 3_600_000;

/** A real controller on its own database, and direct access to that database. */
async function startControl(dir: string, database: FakeServer, second: FakeServer, bucket: FakeBucket) {
  const dataDir = join(dir, 'state');
  const printed: string[] = [];
  const start = (port: number): Promise<Controller> =>
    startController({
      dataDir, masterKeyFile: join(dir, 'master.key'), port, publicUrl: null, logger: false,
      webDir: fileURLToPath(new URL('../dist', import.meta.url)),
      helperDir: '',
      cluster: {
        // The tunnels of both servers end on this computer, so only the CA tells them apart.
        connectMongo: (target) => (second.configured['ca'] === target.ca ? second : database).connectMongo(target),
        helperFile: () => FakeServer.HELPER, wait: database.wait, resolve: async () => ['203.0.113.80'],
        fetch: (async (url: string, init?: RequestInit) =>
          /\/zones\b/.test(url)
            ? Response.json({ success: true, result: [{ id: 'f'.repeat(32), name: 'example.com' }] })
            : bucket.fetch(url, init)) as typeof fetch,
      },
      print: (line) => printed.push(line), onLeaseLost: () => {},
    });
  let controller = await start(0);
  const { url } = controller;
  const db = openDatabase(dataDir);
  const access = new AccessStore(db);
  return {
    url,
    dataDir,
    access,
    audit: new AuditStore(db),
    servers: new ServerStore(db),
    operations: new SqliteOperationStore(db),
    setupCode: () => /Setup code: (\S+)/.exec(printed.join('\n'))?.[1] ?? '',
    /** A ready user and a session cookie in the browser, without the sign-in pages. */
    async signIn(page: Page, role: Role, email = `${role}@example.com`) {
      const { id } = access.findByEmail(email) ?? access.createUser({ email, role });
      access.setPassword(id, 'unusable');
      access.confirmTotp(id, 0);
      const value = access.createSession(id, 'full', Date.now(), HOUR);
      await page.context().addCookies([{ name: 'dbpilot_session', value, url, httpOnly: true, sameSite: 'Strict' }]);
      return { id, email };
    },
    stop: () => controller.stop(),
    async restart() {
      controller = await start(Number(new URL(url).port));
    },
    async close() {
      await controller.stop();
      db.close();
    },
  };
}
export type Control = Awaited<ReturnType<typeof startControl>>;

function newKey() {
  // ssh2 makes a malformed key about once in 400 times.
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

/** A real SSH server in front of a simulated database server. */
async function startSsh(database: FakeServer) {
  const user = newKey();
  const answers = database.facts;
  let logins = 0;
  let server: InstanceType<typeof ssh2.Server>;
  const listen = async (port: number) => {
    server = new ssh2.Server({ hostKeys: [newKey().private] }, (client) => {
      client.on('error', () => {});
      if (database.locksOut) return void client.end();
      client.on('authentication', (ctx) => {
        const key = Buffer.from(user.public.split(' ')[1] ?? '', 'base64');
        if (ctx.method === 'publickey' && ctx.key.data.equals(key)) {
          if (ctx.signature) logins++;
          ctx.accept();
        } else ctx.reject(['publickey']);
      });
      client.on('session', (accept) =>
        accept().on('exec', (ok, _no, info) => {
          const channel = ok();
          const input: Buffer[] = [];
          channel.on('data', (part: Buffer) => input.push(part));
          channel.on('end', () => {
            void database.openSsh({} as never, '').then((session) =>
              session.exec(info.command, { timeoutMs: 1000, stdin: Buffer.concat(input) })).then(({ code, stdout, stderr }) => {
                channel.write(stdout);
                channel.stderr.write(stderr);
                channel.exit(code);
                channel.end();
              }, () => client.end());
          });
        }));
    });
    await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
  };
  const port = await listen(0);
  const close = () => new Promise<void>((done) => server.close(() => done()));
  return {
    port,
    answers,
    privateKey: user.private,
    logins: () => logins,
    /** The same address, but another server. */
    async replace() {
      await close();
      await listen(port);
    },
    close,
  };
}
export type Ssh = Awaited<ReturnType<typeof startSsh>>;

export const test = base.extend<{
  database: FakeServer; second: FakeServer; bucket: FakeBucket; control: Control; ssh: Ssh; secondSsh: Ssh; noBrowserErrors: void; expectedErrors: RegExp[];
}>({
  bucket: async ({}, use) => use(new FakeBucket()),
  database: async ({ bucket }, use) => use(Object.assign(new FakeServer(), { storage: bucket })),
  second: async ({ bucket }, use) => use(Object.assign(new FakeServer(), { storage: bucket })),
  control: async ({ database, second, bucket }, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'dbpilot-e2e-'));
    const control = await startControl(dir, database, second, bucket);
    await use(control);
    await control.close();
    rmSync(dir, { recursive: true, force: true });
  },
  ssh: async ({ database }, use) => {
    const ssh = await startSsh(database);
    await use(ssh);
    await ssh.close();
  },
  secondSsh: async ({ second }, use) => {
    const ssh = await startSsh(second);
    await use(ssh);
    await ssh.close();
  },
  expectedErrors: async ({}, use) => use([]),
  noBrowserErrors: [
    async ({ page, expectedErrors }, use) => {
      const problems: string[] = [];
      page.on('pageerror', (error) => problems.push(error.message));
      page.on('console', (message) => {
        // The browser itself logs refused requests. Those are expected in some tests.
        const { type, text } = { type: message.type(), text: message.text() };
        if (type === 'error' && !text.startsWith('Failed to load resource')) problems.push(text);
      });
      await use();
      expect(problems.filter((text) => !expectedErrors.some((allowed) => allowed.test(text)))).toEqual([]);
    },
    { auto: true },
  ],
});

/** A server that dbpilot already knows. Its host key is confirmed by the real scan. */
export async function addServer(page: Page, control: Control, ssh: Ssh, name = 'db1'): Promise<void> {
  await control.signIn(page, 'owner');
  const scan = await page.request.post(`${control.url}/api/servers/scan`, { data: { host: '127.0.0.1', port: ssh.port } });
  const { hostKey } = (await scan.json()) as { hostKey: string };
  const added = await page.request.post(`${control.url}/api/servers`, {
    data: { name, host: '127.0.0.1', port: ssh.port, username: 'dbpilot', privateKey: ssh.privateKey, hostKey },
  });
  expect(added.status()).toBe(201);
}
export const succeeded = (page: Page) => expect(page.getByRole('status')).toContainText('Succeeded', { timeout: process.env.CI ? 90_000 : 20_000 });

export async function createDatabase(page: Page, control: Control): Promise<void> {
  await page.goto(`${control.url}/databases`);
  await page.getByRole('link', { name: 'Create database' }).click();
  await page.getByLabel('Name').fill('shop');
  await page.getByLabel("Server's own IPv4 address").fill('10.0.0.5');
  await page.getByRole('button', { name: 'Create database' }).click();
  await succeeded(page);
}

/** WCAG 2.2 AA checks that a program can do, in light and dark, and no sideways scrolling at 320 px. */
export async function expectAccessible(page: Page): Promise<void> {
  for (const colorScheme of ['light', 'dark'] as const) {
    // Without motion, colors are final at once: a color still fading would be measured half way.
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
      .analyze();
    expect(violations.map((v) => `${colorScheme}: ${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: 'light' });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  if (size) await page.setViewportSize(size);
}
