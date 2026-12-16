import { readFileSync, statSync } from 'node:fs';
import type { KeyRing } from './key-ring.ts';
import type { ServerRecord } from './server-store.ts';

const context = (serverId: string): string => `server:${serverId}:ssh-key`;

export function sealServerKey(keys: KeyRing, serverId: string, privateKey: string): Buffer {
  return keys.seal(privateKey, context(serverId));
}

/** `keys` is a function because servers with a key file need no encryption key. */
export function readServerKey(
  server: Pick<ServerRecord, 'id' | 'keyPath' | 'keySealed'>,
  keys: () => KeyRing,
): string {
  if (server.keySealed) return keys().unseal(server.keySealed, context(server.id));
  if (server.keyPath !== null) return readKeyFile(server.keyPath);
  throw new Error('This server has no SSH key');
}

export function readKeyFile(path: string): string {
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`Other users can read ${path}. Run: chmod 600 ${path}`);
  }
  return readFileSync(path, 'utf8');
}
