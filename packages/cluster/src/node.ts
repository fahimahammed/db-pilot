import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ConnectionLostError, HostKeyMismatchError, type RemoteSession } from '@dbpilot/core';
import type { SshTarget } from '@dbpilot/ssh';
import { type KeyRing, readServerKey, type ServerRecord } from '@dbpilot/store';
import { parseSshConnection } from './addresses.ts';
import type { ConnectMongo, Mongo, MongoLogin } from './mongo.ts';

export const HELPER = '/usr/local/sbin/dbpilot-helper';
const RUN_HELPER = `sudo -n ${HELPER}`;
const SUDOERS = '/etc/sudoers.d/dbpilot-helper';
/** The setup guide gives the login user full sudo in this file. */
const LAB_SUDOERS = '/etc/sudoers.d/dbpilot-lab';
const QUICK_MS = 30_000;

export type OpenSsh = (t: SshTarget, expectedFingerprint: string) => Promise<RemoteSession>;

export interface NodeDeps {
  keys: KeyRing;
  openSsh: OpenSsh;
  connectMongo: ConnectMongo;
  /** The helper for this kind of processor, or undefined when it was not built. */
  helperFile(arch: 'amd64' | 'arm64'): Buffer | undefined;
}

export interface HelperStatus {
  busy: boolean;
  kernel: string;
  packages: Record<string, string>;
  mongod: { active: string; enabled: string };
  /** The backup agent. A helper from before backups does not know it. */
  backup?: { active: string; enabled: string };
  firewall: { loaded: boolean; rollbackPending: boolean };
  receipts: Record<string, { operationId: string; argsSha256: string; at: string; result?: string }>;
}

/** The helper takes exactly these bytes, so the controller can tell later whether they were used. */
export const argsHash = (args: object): string =>
  createHash('sha256').update(JSON.stringify(args)).digest('hex');

/** One database server during one operation. It connects when it is needed. */
export class DatabaseNode {
  readonly server: ServerRecord;
  readonly #deps: NodeDeps;
  #session: Promise<RemoteSession> | undefined;
  #closed = false;

  constructor(server: ServerRecord, deps: NodeDeps) {
    this.server = server;
    this.#deps = deps;
  }

  /** A server that cannot be reached has told us nothing, so this is never a plain failure. */
  async #open(): Promise<RemoteSession> {
    if (this.#closed) throw new ConnectionLostError('dbpilot is stopping');
    const { host, port, username, hostKey } = this.server;
    const privateKey = readServerKey(this.server, () => this.#deps.keys);
    let session: RemoteSession;
    try {
      session = await this.#deps.openSsh({ host, port, username, privateKey }, hostKey);
    } catch (cause) {
      if (cause instanceof HostKeyMismatchError) throw cause;
      throw new ConnectionLostError(cause instanceof Error ? cause.message : String(cause), { cause });
    }
    if (this.#closed) {
      session.close();
      throw new ConnectionLostError('dbpilot is stopping');
    }
    return session;
  }

  session(): Promise<RemoteSession> {
    return (this.#session ??= this.#open());
  }

  /** Ends the connection. The next question opens a new one. */
  disconnect(): void {
    this.#session?.then((s) => s.close(), () => {});
    this.#session = undefined;
  }

  close(): void {
    this.#closed = true;
    this.disconnect();
  }

  async exec(command: string, stdin?: string | Uint8Array, timeoutMs = QUICK_MS) {
    try {
      const session = await this.session();
      return await session.exec(command, stdin === undefined ? { timeoutMs } : { timeoutMs, stdin });
    } catch (error) {
      // This connection is of no use any more. A later step or a resume gets a new one.
      if (error instanceof ConnectionLostError) this.disconnect();
      throw error;
    }
  }

  async helper(
    operationId: string,
    op: string,
    args: object = {},
    { timeoutMs = QUICK_MS * 4, body }: { timeoutMs?: number; body?: (line: string) => Readable } = {},
  ): Promise<unknown> {
    const line = `${JSON.stringify({ protocol: 1, operationId, op, args })}\n`;
    let answer: { code: number; stdout: string; stderr: string };
    if (body) {
      const session = await this.session();
      answer = await session.exec(RUN_HELPER, { timeoutMs, stdin: body(line) });
    } else {
      answer = await this.exec(RUN_HELPER, line, timeoutMs);
    }
    const parsed = parseAnswer(answer.stdout);
    if (!parsed) {
      const why = answer.stderr.trim().slice(0, 300) || `exit code ${answer.code}`;
      throw new Error(`The dbpilot helper on ${this.server.name} does not work: ${why}`);
    }
    if (parsed.ok) return parsed.result;
    if (/another operation is still running/.test(parsed.error ?? '')) {
      throw new ConnectionLostError('Earlier work is still running on the server');
    }
    throw new Error(parsed.error ?? 'The helper gave no reason');
  }

  /** The real state. While other work is running it can change at any moment, so that is no answer. */
  async status(): Promise<HelperStatus> {
    const status = (await this.helper('status', 'status')) as HelperStatus;
    if (typeof status?.busy !== 'boolean' || !status.receipts || !status.packages || !status.mongod || !status.firewall) {
      throw new Error(`The dbpilot helper on ${this.server.name} gave an answer that dbpilot does not know`);
    }
    if (status.busy) throw new ConnectionLostError('Earlier work is still running on the server');
    return status;
  }

  async hasHelper(): Promise<boolean> {
    return (await this.exec(`test -x ${HELPER}`)).code === 0;
  }

  async #installedHash(): Promise<string | undefined> {
    const { code, stdout } = await this.exec(`sha256sum ${HELPER}`);
    return code === 0 ? /^[0-9a-f]{64}/.exec(stdout)?.[0] : undefined;
  }

  async #wantedHelper(): Promise<Buffer> {
    const machine = (await this.exec('uname -m')).stdout.trim();
    const arch = { x86_64: 'amd64', aarch64: 'arm64' }[machine] as 'amd64' | 'arm64' | undefined;
    const file = arch && this.#deps.helperFile(arch);
    if (!arch) throw new Error(`The ${machine} processor is not supported`);
    if (!file) throw new Error('The server helper is not built. Run on the control VPS: pnpm build');
    return file;
  }

  async helperIsCurrent(): Promise<boolean> {
    const wanted = createHash('sha256').update(await this.#wantedHelper()).digest('hex');
    if ((await this.#installedHash()) !== wanted) return false;
    if ((await this.exec(`sudo -n -l ${HELPER}`)).code !== 0) return false;
    // With full sudo, the question above says nothing about the helper's own permission.
    return (await this.exec('sudo -n true')).code !== 0 || (await this.#hasOwnPermission());
  }

  /**
   * Installs or updates the helper. This needs full sudo, which the server has only until its
   * database is ready. After that, the installed helper stays as it is.
   */
  async installHelper(): Promise<void> {
    const file = await this.#wantedHelper();
    if (await this.helperIsCurrent()) return;
    if ((await this.exec('sudo -n true')).code !== 0) {
      if (await this.hasHelper()) return;
      throw new Error('The login user cannot use sudo without a password. Follow section B of docs/04-setup-guide.md.');
    }
    const { username } = this.server;
    // In a sudoers file, ALL means every user.
    if (username === 'ALL' || !/^[\w.-]+$/.test(username)) throw new Error('This login user cannot be used');

    await this.#asRoot(`tee ${HELPER}.new > /dev/null`, file, 120_000);
    await this.#asRoot(`chown root:root ${HELPER}.new`);
    await this.#asRoot(`chmod 0755 ${HELPER}.new`);
    await this.#asRoot(`mv -f ${HELPER}.new ${HELPER}`);
    const hash = createHash('sha256').update(file).digest('hex');
    if ((await this.#installedHash()) !== hash) throw new Error('The helper did not arrive complete');

    // The empty "" allows the helper only without arguments. sudo ignores file names with a dot.
    await this.#asRoot(`tee ${SUDOERS}.new > /dev/null`, `${username} ALL=(root) NOPASSWD: ${HELPER} ""\n`);
    await this.#asRoot(`chmod 0440 ${SUDOERS}.new`);
    await this.#asRoot(`visudo -cf ${SUDOERS}.new`);
    await this.#asRoot(`mv -f ${SUDOERS}.new ${SUDOERS}`);
  }

  async #asRoot(command: string, stdin?: string | Uint8Array, timeoutMs?: number): Promise<void> {
    const { code, stderr } = await this.exec(`sudo -n ${command}`, stdin, timeoutMs);
    if (code !== 0) throw new Error(`"sudo ${command}" failed: ${stderr.trim().slice(0, 300)}`);
  }

  async hasFullRoot(): Promise<boolean> {
    // After the file is gone, sudo refuses this question, which is the same answer.
    return (await this.exec(`sudo -n test -e ${LAB_SUDOERS}`)).code === 0;
  }

  async removeFullRoot(): Promise<void> {
    if (!(await this.#hasOwnPermission())) throw new Error('The helper has no permission of its own yet');
    await this.#asRoot(`rm -f ${LAB_SUDOERS}`);
  }

  async #hasOwnPermission(): Promise<boolean> {
    return (await this.exec(`sudo -n test -f ${SUDOERS}`)).code === 0;
  }

  async whoConnects(): Promise<{ controller: string; port: number }> {
    return parseSshConnection((await this.exec('printenv SSH_CONNECTION')).stdout);
  }

  /** Runs MongoDB commands through an SSH tunnel. */
  async mongo<T>(ca: string, login: MongoLogin | null, work: (mongo: Mongo) => Promise<T>): Promise<T> {
    const tunnel = await (await this.session()).forward(27017);
    try {
      const mongo = await this.#deps.connectMongo({ port: tunnel.port, ca, login });
      try {
        return await work(mongo);
      } finally {
        await mongo.close();
      }
    } finally {
      tunnel.close();
    }
  }
}

function parseAnswer(text: string): { ok: boolean; result?: unknown; error?: string } | undefined {
  try {
    const answer = JSON.parse(text) as { protocol?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    if (answer?.protocol !== 1 || typeof answer.ok !== 'boolean') return undefined;
    return {
      ok: answer.ok,
      result: answer.result,
      ...(typeof answer.error === 'string' && { error: answer.error }),
    };
  } catch {
    return undefined;
  }
}
