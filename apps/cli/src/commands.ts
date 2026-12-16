import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  collectFacts,
  evaluatePreflight,
  HOST_NAME,
  HostKeyMismatchError,
  LOGIN_NAME,
  type RemoteSession,
  safeText,
  SERVER_NAME,
} from '@dbpilot/core';
import type { SshTarget } from '@dbpilot/ssh';
import {
  AccessStore,
  AuditStore,
  type Database,
  KeyRing,
  readKeyFile,
  readServerKey,
  type ServerStore,
} from '@dbpilot/store';

export interface CliDeps {
  db: Database;
  masterKeyFile: string;
  servers: ServerStore;
  /** Opens the encryption keys. Only servers added through the API need them. */
  keys(): KeyRing;
  scanHostKey(t: { host: string; port: number }): Promise<string>;
  openSsh(t: SshTarget, expectedFingerprint: string): Promise<RemoteSession>;
  ask(question: string): Promise<string>;
  print(line: string): void;
}

export interface AddInput {
  name: string;
  host: string;
  port: string;
  user: string;
  key: string;
}

export function serverAdd(deps: CliDeps, input: AddInput): Promise<number> {
  return reportErrors(deps, async () => {
    const { name, host, user: username } = input;
    if (!SERVER_NAME.test(name)) {
      throw new Error('The name must start with a letter and use only a-z, 0-9 and "-" (at most 32).');
    }
    if (!HOST_NAME.test(host)) throw new Error('Enter an IP address or host name.');
    if (!LOGIN_NAME.test(username)) throw new Error('Enter the login user of the server.');
    const port = /^\d+$/.test(input.port) ? Number(input.port) : 0;
    if (port < 1 || port > 65535) throw new Error('The port must be a number from 1 to 65535.');
    if (deps.servers.list().some((s) => s.name === name)) {
      throw new Error(`A server named ${name} already exists`);
    }
    const keyPath = resolve(input.key);
    const privateKey = readKeyFile(keyPath);

    const hostKey = await deps.scanHostKey({ host, port });
    deps.print(`Host key of ${host}:${port}: ${hostKey}`);
    deps.print("Compare it with the fingerprint shown in your provider's console.");
    const answer = await deps.ask('Does this match your server? (yes/no) ');
    if (answer.trim() !== 'yes') {
      deps.print('Not confirmed. Nothing was saved.');
      return 1;
    }

    const session = await deps.openSsh({ host, port, username, privateKey }, hostKey);
    session.close();
    deps.servers.add({ id: randomUUID(), name, host, port, username, keyPath, keySealed: null, hostKey });
    deps.print(`Saved ${name}. Next: dbpilot server check ${name}`);
    return 0;
  });
}

export function serverList(deps: CliDeps): number {
  const servers = deps.servers.list();
  if (servers.length === 0) deps.print('No servers yet.');
  for (const s of servers) deps.print(`${s.name}  ${s.username}@${s.host}:${s.port}  ${s.hostKey}`);
  return 0;
}

export function serverCheck(deps: CliDeps, name: string): Promise<number> {
  return reportErrors(deps, async () => {
    const server = deps.servers.getByName(name);
    const { host, port, username, hostKey } = server;
    const privateKey = readServerKey(server, deps.keys);
    const session = await deps.openSsh({ host, port, username, privateKey }, hostKey);
    try {
      const findings = evaluatePreflight(await collectFacts(session));
      for (const f of findings) deps.print(`${f.level.toUpperCase()}  ${f.code}: ${f.message}`);
      const blocked = findings.some((f) => f.level === 'block');
      deps.print(blocked ? `${name} is not ready.` : `${name} is ready.`);
      return blocked ? 2 : 0;
    } finally {
      session.close();
    }
  });
}

const INVITE_MS = 7 * 24 * 3_600_000;

/** For someone who lost their password or 2FA. Only people with access to this computer can run it. */
export function userReset(deps: CliDeps, email: string): number {
  const access = new AccessStore(deps.db);
  const user = access.findByEmail(email);
  if (!user) {
    deps.print(`Error: there is no user with the email ${safeText(email)}`);
    return 1;
  }
  const code = deps.db
    .transaction(() => {
      access.resetUser(user.id);
      new AuditStore(deps.db).record({
        actor: 'local command', action: 'user.reset', target: user.email, result: 'ok',
      });
      return access.createInvite(user.id, Date.now(), INVITE_MS);
    })
    .immediate();
  deps.print(`${user.email} is signed out everywhere, and their API tokens are removed.`);
  deps.print('They set a new password and 2FA with this code within 7 days.');
  deps.print(`Invite code: ${code}`);
  return 0;
}

export function keyRecover(deps: CliDeps): Promise<number> {
  return reportErrors(deps, async () => {
    const recoveryKey = await deps.ask('Recovery key: ');
    deps.db
      .transaction(() => {
        KeyRing.recover(deps.db, deps.masterKeyFile, recoveryKey);
        new AuditStore(deps.db).record({
          actor: 'local command', action: 'master_key.recover', result: 'ok',
        });
      })
      .immediate();
    deps.print(`Saved a new master key in ${deps.masterKeyFile}. The recovery key still works.`);
    return 0;
  });
}

async function reportErrors(deps: CliDeps, work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (error) {
    deps.print(`Error: ${safeText(error instanceof Error ? error.message : String(error))}`);
    if (error instanceof HostKeyMismatchError) {
      deps.print(
        "The server's host key changed, so dbpilot did not log in. Someone may be intercepting the connection, or the server was reinstalled. Compare the fingerprint in your provider's console before you trust it.",
      );
    }
    return 1;
  }
}
