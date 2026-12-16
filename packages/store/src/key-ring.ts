import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Database } from './database.ts';

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;

const SNAPSHOT = Buffer.from('dbpilot controller backup 1\n');

type Slot = 'master' | 'recovery';

/**
 * Encrypts secrets with a data key. The database holds that key only in wrapped form:
 * once for the master key file, and once for the recovery key that is kept offline.
 */
export class KeyRing {
  readonly #db: Database;
  readonly #dataKey: Buffer;

  private constructor(db: Database, dataKey: Buffer) {
    this.#db = db;
    this.#dataKey = dataKey;
  }

  /** Creates keys only for a database that has none. A lost key is an error. */
  static open(db: Database, masterKeyFile: string): KeyRing {
    return db
      .transaction(() => {
        const wrapped = readSlot(db, 'master');
        if (wrapped) {
          if (!existsSync(masterKeyFile)) {
            throw new Error(
              `The master key file ${masterKeyFile} is missing. Restore it, or run: dbpilot key recover`,
            );
          }
          const dataKey = unwrap(wrapped, readMasterKey(masterKeyFile), 'master');
          if (!dataKey) throw new Error(`The master key in ${masterKeyFile} does not match this database`);
          return new KeyRing(db, dataKey);
        }
        const masterKey = existsSync(masterKeyFile)
          ? readMasterKey(masterKeyFile)
          : createMasterKey(masterKeyFile);
        const dataKey = randomBytes(32);
        writeSlot(db, 'master', encrypt(dataKey, masterKey, 'slot:master'));
        return new KeyRing(db, dataKey);
      })
      .immediate();
  }

  /** Uses the recovery key to make a new master key file. */
  static recover(db: Database, masterKeyFile: string, recoveryKey: string): KeyRing {
    return db
      .transaction(() => {
        if (existsSync(masterKeyFile)) {
          throw new Error(`${masterKeyFile} already exists. Move it away first, then try again.`);
        }
        const wrapped = readSlot(db, 'recovery');
        if (!wrapped) throw new Error('This database has no recovery key');
        const dataKey = unwrapWithRecoveryKey(wrapped, recoveryKey);
        if (!dataKey) throw new Error('This recovery key does not match this database');
        writeSlot(db, 'master', encrypt(dataKey, createMasterKey(masterKeyFile), 'slot:master'));
        return new KeyRing(db, dataKey);
      })
      .immediate();
  }

  /** `context` says what the secret is for. The same context is needed to read it. */
  seal(plain: string, context: string): Buffer {
    return encrypt(Buffer.from(plain, 'utf8'), this.#dataKey, `secret:${context}`);
  }

  unseal(sealed: Buffer, context: string): string {
    return decrypt(sealed, this.#dataKey, `secret:${context}`).toString('utf8');
  }

  hasRecoveryKey(): boolean {
    return readSlot(this.#db, 'recovery') !== undefined;
  }

  /** Encrypts a copy of the database. The result also holds the data key, locked by the recovery key. */
  sealSnapshot(plain: Buffer): Buffer {
    const wrapped = readSlot(this.#db, 'recovery');
    if (!wrapped) throw new Error('Create a recovery key first. Without it, nobody could open the backup');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(wrapped.length);
    return Buffer.concat([SNAPSHOT, length, wrapped, encrypt(plain, this.#dataKey, 'snapshot')]);
  }

  /** Needs nothing from the old controller, only the recovery key. */
  static openSnapshot(sealed: Buffer, recoveryKey: string): Buffer {
    const start = SNAPSHOT.length + 2;
    if (sealed.length < start || !sealed.subarray(0, SNAPSHOT.length).equals(SNAPSHOT)) {
      throw new Error('This file is not a controller backup');
    }
    const end = start + sealed.readUInt16BE(SNAPSHOT.length);
    const dataKey = unwrapWithRecoveryKey(sealed.subarray(start, end), recoveryKey);
    if (!dataKey) throw new Error('This recovery key does not match this backup');
    return decrypt(sealed.subarray(end), dataKey, 'snapshot');
  }

  /** Returns a new recovery key to keep offline. The previous one stops working. */
  createRecoveryKey(): string {
    const key = randomBytes(32);
    writeSlot(this.#db, 'recovery', encrypt(this.#dataKey, key, 'slot:recovery'));
    return (key.toString('hex').toUpperCase().match(/.{8}/g) ?? []).join('-');
  }
}

function encrypt(plain: Buffer, key: Buffer, context: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

function decrypt(sealed: Buffer, key: Buffer, context: string): Buffer {
  try {
    if (sealed.length < HEADER_BYTES || sealed[0] !== VERSION) throw new Error('unknown format');
    const iv = sealed.subarray(1, 1 + IV_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(sealed.subarray(1 + IV_BYTES, HEADER_BYTES));
    return Buffer.concat([decipher.update(sealed.subarray(HEADER_BYTES)), decipher.final()]);
  } catch (cause) {
    throw new Error('Cannot decrypt a stored secret', { cause });
  }
}

function unwrap(wrapped: Buffer, key: Buffer, slot: Slot): Buffer | undefined {
  try {
    return decrypt(wrapped, key, `slot:${slot}`);
  } catch {
    return undefined;
  }
}

function unwrapWithRecoveryKey(wrapped: Buffer, recoveryKey: string): Buffer | undefined {
  const text = recoveryKey.replace(/[\s-]/g, '');
  return /^[0-9a-f]{64}$/i.test(text) ? unwrap(wrapped, Buffer.from(text, 'hex'), 'recovery') : undefined;
}

function readSlot(db: Database, kind: Slot): Buffer | undefined {
  return db.prepare('SELECT sealed FROM key_slots WHERE kind = ?').pluck().get(kind) as
    | Buffer
    | undefined;
}

function writeSlot(db: Database, kind: Slot, sealed: Buffer): void {
  db.prepare(
    `INSERT INTO key_slots (kind, sealed) VALUES (?, ?)
     ON CONFLICT (kind) DO UPDATE SET sealed = excluded.sealed`,
  ).run(kind, sealed);
}

function createMasterKey(file: string): Buffer {
  const key = randomBytes(32);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // 'wx' never overwrites. `flush` saves the key before anything is encrypted with it.
  writeFileSync(file, `${key.toString('base64')}\n`, { flag: 'wx', mode: 0o600, flush: true });
  return key;
}

function readMasterKey(file: string): Buffer {
  if ((statSync(file).mode & 0o077) !== 0) {
    throw new Error(`Other users can read ${file}. Run: chmod 600 ${file}`);
  }
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error(`${file} does not contain a master key`);
  return key;
}
