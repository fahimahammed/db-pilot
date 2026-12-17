import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** install.sh with the public key that releases are signed with. */
export function installerFor(publicKeyPem: string): string {
  const script = readFileSync(join(import.meta.dirname, 'install.sh'), 'utf8');
  if (!/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n?$/.test(publicKeyPem)) throw new Error('Not a public key');
  return script.replace('@RELEASE_KEY@', publicKeyPem.trim());
}
