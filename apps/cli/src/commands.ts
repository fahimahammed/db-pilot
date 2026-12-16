import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  collectFacts,
  evaluatePreflight,
  HostKeyMismatchError,
  type RemoteSession,
} from '@dbpilot/core';
import type { SshTarget } from '@dbpilot/ssh';
import type { ServerStore } from '@dbpilot/store';

export interface CliDeps {
  servers: ServerStore;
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
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
      throw new Error('The name must start with a letter and use only a-z, 0-9 and "-" (at most 32).');
    }
    if (!/^[A-Za-z0-9.:_%-]+$/.test(host)) throw new Error('Enter an IP address or host name.');
    if (!/^[\w.-]+$/.test(username)) throw new Error('Enter the login user of the server.');
    const port = /^\d+$/.test(input.port) ? Number(input.port) : 0;
    if (port < 1 || port > 65535) throw new Error('The port must be a number from 1 to 65535.');
    if (deps.servers.list().some((s) => s.name === name)) {
      throw new Error(`A server named ${name} already exists`);
    }
    const keyPath = resolve(input.key);
    const privateKey = readPrivateKey(keyPath);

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
    deps.servers.add({ id: randomUUID(), name, host, port, username, keyPath, hostKey });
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
    const { host, port, username, keyPath, hostKey } = deps.servers.getByName(name);
    const privateKey = readPrivateKey(keyPath);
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

function readPrivateKey(path: string): string {
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`Other users can read ${path}. Run: chmod 600 ${path}`);
  }
  return readFileSync(path, 'utf8');
}

/** Servers can put text in errors. Control characters could rewrite what the user sees. */
function safeText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, 1000);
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
