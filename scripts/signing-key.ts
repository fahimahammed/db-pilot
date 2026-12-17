/**
 * Makes the release signing key, once. The private key must never be in this repository: keep it
 * offline or in the CI secret store. Only the public key, release-key.pem, is committed.
 *
 *   node scripts/signing-key.ts /a/safe/place/dbpilot-release.key
 */
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = join(import.meta.dirname, '..');
const target = process.argv[2];
if (!target) throw new Error('Name a file outside this repository for the private key');
const path = resolve(target);
if (!relative(root, path).startsWith('..')) throw new Error('The private key cannot be inside the repository');
if (existsSync(path)) throw new Error(`${path} exists. dbpilot never overwrites a signing key`);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
writeFileSync(join(root, 'release-key.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
console.log(`The private key is in ${path}. Commit release-key.pem, and store the private key as the RELEASE_SIGNING_KEY secret.`);
