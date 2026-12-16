import { createHash } from 'node:crypto';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { ConnectionLostError, HostKeyMismatchError, type RemoteSession } from '@dbpilot/core';
import ssh2, { type ConnectConfig } from 'ssh2';

const CONNECT_TIMEOUT_MS = 15_000;
const OUTPUT_LIMIT_BYTES = 1024 * 1024;

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  privateKey: string;
}

/** The same form that `ssh-keygen -lf` prints. */
export function fingerprint(hostKey: Buffer): string {
  return `SHA256:${createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '')}`;
}

/** Reads the server's key and disconnects before login. */
export async function scanHostKey(t: { host: string; port: number }): Promise<string> {
  let found: string | undefined;
  try {
    const client = await connect({ host: t.host, port: t.port, username: 'dbpilot' }, (seen) => {
      found = seen;
      return false;
    });
    client.destroy();
  } catch (error) {
    // Refusing the key always ends in an error. It only matters if no key arrived.
    if (found === undefined) throw error;
  }
  if (found === undefined) throw new Error(`${t.host}:${t.port} sent no host key`);
  return found;
}

export async function openSsh(t: SshTarget, expectedFingerprint: string): Promise<RemoteSession> {
  let found: string | undefined;
  try {
    const client = await connect(
      {
        host: t.host,
        port: t.port,
        username: t.username,
        privateKey: t.privateKey,
        authHandler: ['publickey'],
      },
      (seen) => {
        found = seen;
        return seen === expectedFingerprint;
      },
    );
    return new SshSession(client);
  } catch (error) {
    if (found !== undefined && found !== expectedFingerprint) {
      throw new HostKeyMismatchError(
        `${t.host}:${t.port} showed host key ${found}, expected ${expectedFingerprint}`,
        { cause: error },
      );
    }
    throw error;
  }
}

function connect(
  config: ConnectConfig,
  acceptKey: (fingerprint: string) => boolean,
): Promise<ssh2.Client> {
  const where = `${config.host}:${config.port}`;
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    const fail = (message: string, cause?: Error): void => {
      client.destroy();
      reject(new Error(`Cannot connect to ${where}: ${message}`, { cause }));
    };
    client.on('ready', () => resolve(client));
    // This listener stays after login. Without one, a later network error would stop the process.
    client.on('error', (error) =>
      fail(error.level === 'client-timeout' ? 'timed out' : error.message, error),
    );
    client.on('close', () => fail('the server closed the connection'));
    client.connect({
      ...config,
      readyTimeout: CONNECT_TIMEOUT_MS,
      // Long commands say nothing for minutes. This keeps the connection open, and notices when it is gone.
      keepaliveInterval: 15_000,
      keepaliveCountMax: 4,
      algorithms: { serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512'] },
      hostVerifier: (key: Buffer) => acceptKey(fingerprint(key)),
    });
  });
}

class SshSession implements RemoteSession {
  readonly #client: ssh2.Client;

  constructor(client: ssh2.Client) {
    this.#client = client;
  }

  exec(
    command: string,
    { timeoutMs, stdin }: { timeoutMs: number; stdin?: string | Uint8Array | Readable },
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const onClose = (): void => lost('the connection closed');
      const timer = setTimeout(() => abandon(`no answer within ${timeoutMs} ms`), timeoutMs);
      const finish = (): void => {
        clearTimeout(timer);
        this.#client.off('close', onClose);
      };
      const lost = (why: string, cause?: unknown): void => {
        finish();
        reject(new ConnectionLostError(`Outcome unknown: ${why}`, { cause }));
      };
      // The command may still be running on the server, so this connection is not used again.
      const abandon = (why: string): void => {
        lost(why);
        this.#client.destroy();
      };
      this.#client.on('close', onClose);

      try {
        this.#client.exec(command, (error, channel) => {
          if (error) return lost(error.message, error);
          const stdout: Buffer[] = [];
          const stderr: Buffer[] = [];
          let size = 0;
          const collect = (into: Buffer[]) => (chunk: Buffer) => {
            size += chunk.length;
            if (size > OUTPUT_LIMIT_BYTES) abandon('the command passed the 1 MiB output limit');
            else into.push(chunk);
          };
          channel.on('data', collect(stdout));
          channel.stderr.on('data', collect(stderr));
          channel.on('close', (code?: number | null, signal?: string) => {
            if (typeof code === 'number') {
              finish();
              resolve({
                code,
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
              });
            } else if (signal) {
              finish();
              reject(new Error(`The command was stopped by signal ${signal}`));
            } else {
              lost('the command ended without an exit code');
            }
          });
          // A command may stop before it has read everything. Its exit code tells more than this error.
          channel.on('error', () => {});
          if (stdin instanceof Readable) {
            stdin.once('error', (problem) => abandon(`the input failed: ${problem.message}`));
            channel.once('close', () => stdin.destroy());
            stdin.pipe(channel);
          } else {
            channel.end(stdin);
          }
        });
      } catch (error) {
        lost('the connection is already closed', error);
      }
    });
  }

  async forward(remotePort: number): Promise<{ port: number; close(): void }> {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      try {
        this.#client.forwardOut('127.0.0.1', socket.remotePort ?? 0, '127.0.0.1', remotePort, (error, channel) => {
          if (error) return socket.destroy();
          channel.on('error', () => socket.destroy());
          channel.once('close', () => socket.destroy());
          socket.once('close', () => channel.destroy());
          socket.pipe(channel).pipe(socket);
        });
      } catch {
        socket.destroy();
      }
    });
    const close = (): void => {
      this.#client.off('close', close);
      server.close();
      for (const socket of sockets) socket.destroy();
    };
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // Only programs on this computer can connect, and MongoDB still asks them to log in.
      server.listen(0, '127.0.0.1', resolve);
    });
    this.#client.on('close', close);
    return { port: (server.address() as AddressInfo).port, close };
  }

  close(): void {
    this.#client.destroy();
  }
}
