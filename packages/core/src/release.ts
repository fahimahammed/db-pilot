import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';

/** What a release contains. `manifest.sig` is an Ed25519 signature of the exact bytes of `manifest.json`. */
export interface Manifest {
  version: string;
  /** The Node.js version that the release runs on, shipped beside it. */
  node: string;
  createdAt: string;
  files: { path: string; size: number; sha256: string }[];
}
export const MANIFEST = 'manifest.json';
export const SIGNATURE = 'manifest.sig';
const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function inside(path: string): string {
  const clean = normalize(path);
  if (clean.startsWith('..') || clean.startsWith('/') || clean.includes('\0') || clean !== path) {
    throw new Error(`${path} is outside the release`);
  }
  return clean;
}

/** Signs every file in `dir` (or only `paths`) and writes the manifest and its signature beside them. */
export function signRelease(
  dir: string, about: Omit<Manifest, 'files'>, privateKeyPem: string | Buffer, paths?: string[],
): Manifest {
  if (!VERSION.test(about.version)) throw new Error(`${about.version} is not a version like 1.2.3`);
  const names = (paths ?? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name))
    .map(inside).filter((n) => n !== MANIFEST && n !== SIGNATURE).sort();
  const manifest: Manifest = {
    ...about,
    files: names.map((path) => {
      const bytes = readFileSync(join(dir, path));
      return { path, size: bytes.length, sha256: sha256(bytes) };
    }),
  };
  const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, MANIFEST), text);
  writeFileSync(join(dir, SIGNATURE), sign(null, text, privateKeyPem).toString('base64'));
  return manifest;
}

/** Throws unless the release in `dir` is signed by the key and no file in it was changed. */
export function verifyRelease(dir: string, publicKeyPem: string | Buffer): Manifest {
  const manifest = readSignedManifest(dir, publicKeyPem);
  for (const file of manifest.files) {
    const path = join(dir, file.path);
    if (!existsSync(path)) throw new Error(`${file.path} is missing from the release`);
    const bytes = readFileSync(path);
    if (bytes.length !== file.size || sha256(bytes) !== file.sha256) {
      throw new Error(`${file.path} does not match the signed release`);
    }
  }
  return manifest;
}

/** The manifest, once its signature is checked. The files it names are not checked yet. */
export function readSignedManifest(dir: string, publicKeyPem: string | Buffer): Manifest {
  const text = readFileSync(join(dir, MANIFEST));
  const signature = Buffer.from(readFileSync(join(dir, SIGNATURE), 'utf8').trim(), 'base64');
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, text, key, signature)) {
    throw new Error('The release is not signed by the dbpilot release key');
  }
  // Only now is the content trusted enough to read.
  const manifest = JSON.parse(text.toString('utf8')) as Manifest;
  if (!VERSION.test(manifest.version) || !Array.isArray(manifest.files)) throw new Error('The signed manifest is not valid');
  for (const file of manifest.files) inside(file.path);
  return manifest;
}

/** True when `a` is a later release than `b`. Anything that is not a plain x.y.z is never newer. */
export function isNewerVersion(a: string, b: string): boolean {
  const [x, y] = [VERSION.exec(a), VERSION.exec(b)];
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d > 0;
  }
  return false;
}
