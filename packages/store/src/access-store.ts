import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConflictError, lowerRole, NotFoundError, type Role } from '@dbpilot/core';
import BetterSqlite3 from 'better-sqlite3';
import type { Database } from './database.ts';

export interface User {
  id: string;
  email: string;
  role: Role;
  /** Password and 2FA are set up. */
  ready: boolean;
  createdAt: string;
}

/** Only for sign-in code. Never send this to a client. */
export interface Credentials {
  id: string;
  email: string;
  role: Role;
  passwordHash: string | null;
  totpSealed: Buffer | null;
  totpConfirmed: boolean;
  totpLastStep: number;
}

export interface TokenInfo {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

interface UserRow {
  id: string;
  email: string;
  role: Role;
  password_hash: string | null;
  totp_sealed: Buffer | null;
  totp_confirmed: number;
  totp_last_step: number;
  created_at: string;
}

const FAILURE_HISTORY_MS = 24 * 3_600_000;

/** These values are long and random, so a plain SHA-256 is enough. Passwords use scrypt. */
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const randomCode = (): string => randomBytes(32).toString('base64url');

/** Times are in milliseconds and come from the caller. */
export class AccessStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** Wrong 2FA codes are counted under this key. */
  static codeFailureKey(userId: string): string {
    return `2fa:${userId}`;
  }

  // Users

  hasUsers(): boolean {
    return this.#db.prepare('SELECT 1 FROM users LIMIT 1').get() !== undefined;
  }

  createFirstOwner({ email, passwordHash }: { email: string; passwordHash: string }): User {
    return this.#write(() => {
      if (this.hasUsers()) throw new ConflictError('dbpilot is already set up');
      const user = this.createUser({ email, role: 'owner' });
      this.setPassword(user.id, passwordHash);
      return user;
    });
  }

  createUser({ email, role }: { email: string; role: Role }): User {
    const id = randomUUID();
    try {
      this.#db
        .prepare('INSERT INTO users (id, email, role, created_at) VALUES (?, ?, ?, ?)')
        .run(id, email, role, new Date().toISOString());
    } catch (cause) {
      if (cause instanceof BetterSqlite3.SqliteError && cause.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new ConflictError('A user with this email already exists', { cause });
      }
      throw cause;
    }
    return this.getUser(id);
  }

  getUser(id: string): User {
    return toUser(this.#row(id));
  }

  listUsers(): User[] {
    return (this.#db.prepare('SELECT * FROM users ORDER BY email').all() as UserRow[]).map(toUser);
  }

  findByEmail(email: string): Credentials | undefined {
    const row = this.#db.prepare('SELECT * FROM users WHERE email = ?').get(email) as
      | UserRow
      | undefined;
    return row && toCredentials(row);
  }

  getCredentials(id: string): Credentials {
    return toCredentials(this.#row(id));
  }

  setRole(id: string, role: Role): void {
    this.#write(() => {
      if (role !== 'owner') this.#keepOneOwner(id);
      this.#db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, this.#row(id).id);
    });
  }

  removeUser(id: string): void {
    this.#write(() => {
      this.#keepOneOwner(id);
      this.#db.prepare('DELETE FROM users WHERE id = ?').run(id);
    });
  }

  /** Removes everything that lets this user in. They need a new invite. */
  resetUser(id: string): void {
    this.#write(() => {
      this.#row(id);
      this.#db
        .prepare(
          `UPDATE users SET password_hash = NULL, totp_sealed = NULL, totp_confirmed = 0,
           totp_last_step = 0 WHERE id = ?`,
        )
        .run(id);
      for (const table of ['sessions', 'api_tokens', 'backup_codes', 'invites']) {
        this.#db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
      }
      this.clearFailures(AccessStore.codeFailureKey(id));
    });
  }

  setPassword(id: string, passwordHash: string): void {
    this.#db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
  }

  // 2FA

  setTotpSecret(id: string, sealed: Buffer): void {
    this.#db
      .prepare('UPDATE users SET totp_sealed = ? WHERE id = ? AND totp_confirmed = 0')
      .run(sealed, id);
  }

  confirmTotp(id: string, step: number): void {
    this.#db
      .prepare('UPDATE users SET totp_confirmed = 1, totp_last_step = ? WHERE id = ?')
      .run(step, id);
  }

  /** Returns false if this step, or a later one, was already used. */
  useTotpStep(id: string, step: number): boolean {
    const { changes } = this.#db
      .prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?')
      .run(step, id, step);
    return changes === 1;
  }

  /** Replaces all earlier backup codes. */
  createBackupCodes(userId: string): string[] {
    const codes = Array.from({ length: 10 }, randomBackupCode);
    this.#write(() => {
      this.#db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(userId);
      const add = this.#db.prepare('INSERT INTO backup_codes (user_id, hash) VALUES (?, ?)');
      for (const code of codes) add.run(userId, sha256(plainCode(code)));
    });
    return codes;
  }

  useBackupCode(userId: string, code: string): boolean {
    const { changes } = this.#db
      .prepare('DELETE FROM backup_codes WHERE user_id = ? AND hash = ?')
      .run(userId, sha256(plainCode(code)));
    return changes === 1;
  }

  // Invites

  /** Replaces an earlier invite of this user. */
  createInvite(userId: string, nowMs: number, ttlMs: number): string {
    const code = randomCode();
    this.#db
      .prepare(
        `INSERT INTO invites (user_id, hash, expires_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET hash = excluded.hash, expires_at = excluded.expires_at`,
      )
      .run(userId, sha256(code), nowMs + ttlMs);
    return code;
  }

  findInvite(code: string, nowMs: number): string | undefined {
    return this.#db
      .prepare('SELECT user_id FROM invites WHERE hash = ? AND expires_at > ?')
      .pluck()
      .get(sha256(code), nowMs) as string | undefined;
  }

  /** Uses up the invite and returns its user. */
  useInvite(code: string, nowMs: number): string | undefined {
    return this.#db
      .prepare('DELETE FROM invites WHERE hash = ? AND expires_at > ? RETURNING user_id')
      .pluck()
      .get(sha256(code), nowMs) as string | undefined;
  }

  // Sessions

  createSession(userId: string, level: 'pending' | 'full', nowMs: number, ttlMs: number): string {
    const token = randomCode();
    this.#write(() => {
      this.#db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowMs);
      this.#db
        .prepare('INSERT INTO sessions (hash, user_id, level, expires_at) VALUES (?, ?, ?, ?)')
        .run(sha256(token), userId, level, nowMs + ttlMs);
    });
    return token;
  }

  findSession(token: string, nowMs: number): { user: User; level: 'pending' | 'full' } | undefined {
    const row = this.#db
      .prepare('SELECT user_id, level FROM sessions WHERE hash = ? AND expires_at > ?')
      .get(sha256(token), nowMs) as { user_id: string; level: 'pending' | 'full' } | undefined;
    return row && { user: this.getUser(row.user_id), level: row.level };
  }

  endSession(token: string): void {
    this.#db.prepare('DELETE FROM sessions WHERE hash = ?').run(sha256(token));
  }

  endSessions(userId: string): void {
    this.#db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  // API tokens

  createToken(
    { userId, name, role }: { userId: string; name: string; role: Role },
    nowMs: number,
    ttlMs: number,
  ): { id: string; token: string } {
    const id = randomUUID();
    const token = `dbp_${randomCode()}`;
    this.#write(() => {
      if (lowerRole(this.#row(userId).role, role) !== role) {
        throw new ConflictError('A token cannot have more rights than its user');
      }
      this.#db
        .prepare(
          `INSERT INTO api_tokens (id, user_id, name, hash, role, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, name, sha256(token), role, new Date(nowMs).toISOString(), nowMs + ttlMs);
    });
    return { id, token };
  }

  /** The role is the lower one of the token and its user now. */
  findToken(token: string, nowMs: number): { id: string; user: User; role: Role } | undefined {
    const row = this.#db
      .prepare(
        'SELECT id, user_id, role, last_used_at FROM api_tokens WHERE hash = ? AND expires_at > ?',
      )
      .get(sha256(token), nowMs) as
      | { id: string; user_id: string; role: Role; last_used_at: string | null }
      | undefined;
    if (!row) return undefined;
    // One write per minute is enough.
    if (nowMs - Date.parse(row.last_used_at ?? '1970') > 60_000) {
      this.#db
        .prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
        .run(new Date(nowMs).toISOString(), row.id);
    }
    const user = this.getUser(row.user_id);
    return { id: row.id, user, role: lowerRole(row.role, user.role) };
  }

  /** Without `userId` it lists the tokens of everyone. */
  listTokens(userId?: string): TokenInfo[] {
    const rows = this.#db
      .prepare(
        `SELECT t.id, u.email, t.name, t.role, t.created_at AS createdAt, t.expires_at AS expiresAt,
           t.last_used_at AS lastUsedAt
         FROM api_tokens t JOIN users u ON u.id = t.user_id
         WHERE @userId IS NULL OR t.user_id = @userId ORDER BY t.created_at, t.id`,
      )
      .all({ userId: userId ?? null }) as (Omit<TokenInfo, 'expiresAt'> & { expiresAt: number })[];
    return rows.map((r) => ({ ...r, expiresAt: new Date(r.expiresAt).toISOString() }));
  }

  /** With `userId` it removes the token only if it belongs to that user. */
  removeToken(id: string, userId?: string): void {
    const { changes } = this.#db
      .prepare('DELETE FROM api_tokens WHERE id = @id AND (@userId IS NULL OR user_id = @userId)')
      .run({ id, userId: userId ?? null });
    if (changes === 0) throw new NotFoundError('Token not found');
  }

  // Failed attempts

  countFailures(key: string, sinceMs: number): number {
    return this.#db
      .prepare('SELECT count(*) FROM auth_failures WHERE key = ? AND at >= ?')
      .pluck()
      .get(key, sinceMs) as number;
  }

  /** Count an attempt before checking it, so parallel attempts cannot pass the limit. */
  addFailure(key: string, nowMs: number): number {
    return this.#write(() => {
      this.#db.prepare('DELETE FROM auth_failures WHERE at < ?').run(nowMs - FAILURE_HISTORY_MS);
      const added = this.#db.prepare('INSERT INTO auth_failures (key, at) VALUES (?, ?)').run(key, nowMs);
      return Number(added.lastInsertRowid);
    });
  }

  removeFailure(id: number): void {
    this.#db.prepare('DELETE FROM auth_failures WHERE rowid = ?').run(id);
  }

  clearFailures(key: string): void {
    this.#db.prepare('DELETE FROM auth_failures WHERE key = ?').run(key);
  }

  #row(id: string): UserRow {
    const row = this.#db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    if (!row) throw new NotFoundError('User not found');
    return row;
  }

  /** An invited owner who never signed in does not count. */
  #keepOneOwner(id: string): void {
    const row = this.#row(id);
    if (row.role !== 'owner' || row.totp_confirmed === 0) return;
    const others = this.#db
      .prepare("SELECT 1 FROM users WHERE role = 'owner' AND totp_confirmed = 1 AND id <> ?")
      .get(id);
    if (!others) throw new ConflictError('dbpilot needs at least one owner who can sign in');
  }

  #write<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }
}

function toUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    ready: row.password_hash !== null && row.totp_confirmed === 1,
    createdAt: row.created_at,
  };
}

function toCredentials(row: UserRow): Credentials {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    passwordHash: row.password_hash,
    totpSealed: row.totp_sealed,
    totpConfirmed: row.totp_confirmed === 1,
    totpLastStep: row.totp_last_step,
  };
}

function randomBackupCode(): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const text = [...randomBytes(16)].map((byte) => letters[byte & 31]).join('');
  return (text.match(/.{4}/g) ?? []).join('-');
}

const plainCode = (code: string): string => code.replace(/[\s-]/g, '').toUpperCase();
