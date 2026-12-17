import { Readable } from 'node:stream';
import { type AddressInfo, connect, createServer, type Server as TcpServer, type Socket } from 'node:net';
import { ConnectionLostError, HostKeyMismatchError, type RemoteSession } from '@dbpilot/core';
import ssh2, { type Connection, type ServerChannel } from 'ssh2';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { fingerprint, openSsh, scanHostKey } from '../ssh.ts';

/** ssh2 1.17 generates a malformed key about once in 400 times, so try again when it does. */
const newKey = () => {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
};
const hostKey = newKey();
const userKey = newKey();
const publicBlob = (publicKey: string) => Buffer.from(publicKey.split(' ')[1] ?? '', 'base64');
const pinned = fingerprint(publicBlob(hostKey.public));

const socketOf = (client: Connection) => (client as unknown as { _sock: Socket })._sock;
type Handler = (channel: ServerChannel, client: Connection) => void;
const commands: Record<string, Handler> = {
  'echo hi': (c) => { c.write('hi\n'); c.exit(0); c.end(); },
  fail: (c) => { c.stderr.write('bad\n'); c.exit(3); c.end(); },
  hang: () => {},
  drop: (_c, client) => { socketOf(client).destroy(); },
  killed: (c) => { c.exit('KILL'); c.end(); },
  huge: (c) => { c.write(Buffer.alloc(2 * 1024 * 1024, 'x')); },
  cat: (c) => {
    c.on('data', (chunk: Buffer) => c.write(chunk));
    c.on('end', () => { c.exit(0); c.end(); });
  },
  // Answers without reading, like a program that stops at once.
  deaf: (c) => { c.exit(1); c.close(); },
  split: (c) => {
    const bytes = Buffer.from('é');
    c.write(bytes.subarray(0, 1));
    setTimeout(() => { c.write(bytes.subarray(1)); c.exit(0); c.end(); }, 20);
  },
};

let server: InstanceType<typeof ssh2.Server>;
let port: number;
let logins: number;
let sessions: RemoteSession[];
let serverSockets: Socket[];
beforeEach(async () => {
  logins = 0;
  sessions = [];
  serverSockets = [];
  server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
    serverSockets.push(socketOf(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      logins++;
      const allowed =
        ctx.method === 'publickey' && ctx.key.data.equals(publicBlob(userKey.public));
      if (allowed) ctx.accept();
      else ctx.reject(['publickey']);
    });
    client.on('request', (_accept, reject) => reject?.());
    client.on('tcpip', (accept, reject, info) => {
      if (info.destIP !== '127.0.0.1' || info.destPort !== 27017) return reject();
      const channel = accept();
      channel.on('data', (chunk: Buffer) => channel.write(`server got ${chunk}`));
      channel.on('end', () => channel.end());
      channel.on('error', () => {});
    });
    client.on('session', (accept) => {
      accept().on('exec', (acceptExec, _reject, info) => {
        const channel = acceptExec();
        channel.on('error', () => {});
        commands[info.command]?.(channel, client);
      });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const s of sessions) s.close();
  // On macOS the test server sometimes misses a client that left while it was sending.
  for (const s of serverSockets) s.destroy();
  await new Promise<void>((done) => server.close(() => done()));
});

const open = async (expected = pinned, privateKey = userKey.private) => {
  const session = await openSsh({ host: '127.0.0.1', port, username: 'dbpilot', privateKey }, expected);
  sessions.push(session);
  return session;
};
const opts = { timeoutMs: 5000 };

test('fingerprint has the same form as ssh-keygen', () => {
  expect(pinned).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
});

test('scanHostKey returns the fingerprint without logging in', async () => {
  expect(await scanHostKey({ host: '127.0.0.1', port })).toBe(pinned);
  expect(logins).toBe(0);
});

test('connects when the fingerprint matches', async () => {
  expect(await (await open()).exec('echo hi', opts)).toEqual({ code: 0, stdout: 'hi\n', stderr: '' });
});

test('refuses a changed host key before login', async () => {
  await expect(open('SHA256:other')).rejects.toThrow(HostKeyMismatchError);
  expect(logins).toBe(0);
});

test('a refused login is an error', async () => {
  await expect(open(pinned, newKey().private)).rejects.toThrow(/authentication/i);
});

test('returns a non-zero exit code without throwing', async () => {
  expect(await (await open()).exec('fail', opts)).toEqual({ code: 3, stdout: '', stderr: 'bad\n' });
});

test('keeps characters that arrive in two parts', async () => {
  expect((await (await open()).exec('split', opts)).stdout).toBe('é');
});

test('a command killed by a signal is an error', async () => {
  await expect((await open()).exec('killed', opts)).rejects.toThrow(/signal/);
});

test('times out a hanging command and closes the connection', async () => {
  const session = await open();
  const start = Date.now();
  await expect(session.exec('hang', { timeoutMs: 200 })).rejects.toThrow(ConnectionLostError);
  expect(Date.now() - start).toBeLessThan(2000);
  await expect(session.exec('echo hi', opts)).rejects.toThrow(ConnectionLostError);
});

test('reports a connection dropped during a command', async () => {
  await expect((await open()).exec('drop', opts)).rejects.toThrow(ConnectionLostError);
});

test('stops reading output above 1 MiB', async () => {
  const result = (await open()).exec('huge', opts);
  await expect(result).rejects.toThrow(/output limit/);
  await expect(result).rejects.toThrow(ConnectionLostError);
});

test('gives up on an unreachable server', { timeout: 20_000 }, async () => {
  const sockets: Socket[] = [];
  const silent: TcpServer = createServer((s) => { s.on('error', () => {}); sockets.push(s); });
  await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
  const target = { host: '127.0.0.1', port: (silent.address() as AddressInfo).port };
  const start = Date.now();
  await Promise.all([
    expect(scanHostKey(target)).rejects.toThrow(/timed out/),
    expect(
      openSsh({ ...target, username: 'dbpilot', privateKey: userKey.private }, pinned),
    ).rejects.toThrow(/timed out/),
  ]);
  expect(Date.now() - start).toBeLessThan(16_000);
  for (const s of sockets) s.destroy();
  silent.close();
});

test.each([
  ['text', 'secret é'],
  ['bytes', Buffer.from('secret é')],
  ['a stream', () => Readable.from([Buffer.from('secret '), Buffer.from('é')])],
])('sends %s to the command', async (_name, stdin) => {
  const input = typeof stdin === 'function' ? stdin() : stdin;
  expect(await (await open()).exec('cat', { ...opts, stdin: input })).toMatchObject({ code: 0, stdout: 'secret é' });
});

test('a large input arrives complete', async () => {
  const stdin = Buffer.alloc(600_000, 'a');
  expect((await (await open()).exec('cat', { ...opts, stdin })).stdout).toHaveLength(600_000);
});

test('a command that does not read its input still answers', async () => {
  const result = await (await open()).exec('deaf', { ...opts, stdin: Buffer.alloc(3_000_000) });
  expect(result.code).toBe(1);
});

test('an input that breaks is reported', async () => {
  const stdin = new Readable({ read() { this.destroy(new Error('disk problem')); } });
  await expect((await open()).exec('cat', { ...opts, stdin })).rejects.toThrow(/disk problem/);
});

const talk = (to: number) => new Promise<string>((done) => {
  const socket = connect(to, '127.0.0.1', () => socket.write('hello'));
  socket.on('data', (data) => { done(String(data)); socket.destroy(); });
  socket.on('error', () => done('refused'));
  socket.on('close', () => done('closed'));
});

test('forwards a local port to the server, until it is closed', async () => {
  const tunnel = await (await open()).forward(27017);
  expect(await Promise.all([talk(tunnel.port), talk(tunnel.port)])).toEqual(['server got hello', 'server got hello']);
  tunnel.close();
  expect(await talk(tunnel.port)).toBe('refused');
});

test('a port that the server does not open closes the local connection', async () => {
  const tunnel = await (await open()).forward(1);
  expect(await talk(tunnel.port)).toBe('closed');
});

test('closing the session closes its tunnels', async () => {
  const session = await open();
  const tunnel = await session.forward(27017);
  session.close();
  await expect.poll(() => talk(tunnel.port)).toBe('refused');
});

test('closed tunnels leave nothing behind', async () => {
  const warnings: string[] = [];
  const note = (warning: Error) => warnings.push(warning.name);
  process.on('warning', note);
  const session = await open();
  for (let i = 0; i < 15; i++) (await session.forward(27017)).close();
  await new Promise((done) => setImmediate(done));
  process.off('warning', note);
  expect(warnings).toEqual([]);
});
