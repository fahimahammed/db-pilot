# Phase 0B API and Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local HTTP API with owner setup, required 2FA, three roles, scoped tokens, an audit log, encrypted secrets, and server routes.

**Architecture:** `packages/store` gains encryption keys, access and audit storage. `apps/api` is a Fastify app built by `buildApp(deps)`, so tests call it without a network port. `apps/api/src/main.ts` takes the controller lease and listens on `127.0.0.1` only.

**Tech Stack:** Fastify 5.12, Zod 4.6, `fastify-type-provider-zod`, `@fastify/swagger`, `@fastify/cookie`. Password hashing, TOTP and encryption use Node's built-in `crypto`.

**Spec:** [`dbpilot.md`](../../dbpilot.md): FR-02, FR-03, FR-04 (API), SEC-1, SEC-6.

## Decisions

| Topic | Choice | Why | Rejected |
|---|---|---|---|
| Passwords | `scrypt` N=2^16, r=8, p=2, at least 12 characters | Built in and stable | argon2 package: another native module |
| 2FA | TOTP required for everyone, plus 10 one-time backup codes | The controller reaches every database | Optional 2FA |
| First owner | One-time setup code, shown only on the control VPS | Nobody else can claim a new install | Open setup page |
| New users and resets | One-time invite code, valid for 7 days | No email service, and the Owner never knows the password | Temporary passwords |
| Sessions | Random token in an `HttpOnly`, `SameSite=Strict` cookie. Only its SHA-256 is stored. 12 hours | Can be ended at once | JWT: hard to revoke |
| API tokens | `dbp_...`, with a role and an expiry of 1 to 365 days. Never more rights than its user has now | Limits a leaked token | Tokens without expiry |
| Secrets | A data key encrypts secrets (AES-256-GCM). It is stored wrapped by the master key file and by the offline recovery key | Replacing a key does not re-encrypt everything | One key for all |
| SSH keys added by API | The content, encrypted | Works from a browser | Paths on the control VPS |

## Global Constraints

- Nothing is installed globally. All dependencies are in the workspace lockfile.
- A route without `config.access` stops the app from starting.
- Passwords, codes, tokens and private keys never appear in logs, errors, audit records or later responses.
- A change and its audit record are saved in one transaction. No transaction is open during SSH or hashing.
- The audit table refuses `UPDATE` and `DELETE`.
- The last Owner cannot be removed or given a lower role.
- The API listens on `127.0.0.1` only. HTTPS arrives with Caddy in Phase 4.

## Review Focus

1. Someone guesses passwords or 2FA codes: attempts are limited, and an outsider cannot lock the Owner out from another address. *(Task 5)*
2. A user is removed or given a lower role while signed in: their session and tokens lose the rights at once. *(Tasks 4 to 6)*
3. The master key file is lost: dbpilot must refuse to start, not create a new key silently. *(Task 2)*
4. A web page on another site sends a request to the local API: refused. *(Task 5)*
5. A 2FA code is used twice: the second use is refused. *(Task 5)*

## Routes

Access: `public`, `pending` (password accepted, 2FA not yet), or roles. *Session* means API tokens are refused.

| Route | Access |
|---|---|
| `GET /api/health` | public |
| `POST /api/setup` `{ setupCode, email, password }` | public, only while there are no users |
| `POST /api/session` `{ email, password }` | public |
| `POST /api/invites/accept` `{ code, password }` | public |
| `POST /api/2fa/enroll`, `POST /api/2fa/confirm` `{ code }` | pending, only before 2FA is set up |
| `POST /api/session/2fa` `{ code }` | pending, only after 2FA is set up |
| `GET /api/session`, `DELETE /api/session` | all roles. `DELETE` is session only |
| `POST /api/me/password` `{ currentPassword, newPassword }` | all roles, session |
| `GET /api/users`, `POST /api/users`, `PATCH /api/users/:id`, `POST /api/users/:id/reset`, `DELETE /api/users/:id` | owner, session |
| `GET /api/tokens`, `POST /api/tokens`, `DELETE /api/tokens/:id` | all roles, session. Own tokens, the Owner sees all |
| `GET /api/audit?before&limit` | owner, operator |
| `POST /api/recovery-key` | owner, session |
| `GET /api/servers` | all roles |
| `POST /api/servers/scan` `{ host, port }`, `POST /api/servers` | owner |
| `POST /api/servers/:name/check` | owner, operator |
| `GET /api/openapi.json` | all roles |

Status codes: 400 bad input, 401 not signed in, 403 refused and audited, 404, 409 conflict, 429 too many attempts, 502 the server could not be reached.

---

### Task 1: Schema version 2 and deferred fixes

**Files:** modify `packages/store/src/{database,operation-store,server-store}.ts`, `packages/core/src/redact.ts`, `apps/cli/src/commands.ts`; create `packages/core/src/{roles,text}.ts`

**Produces:**

```ts
export type Role = 'owner' | 'operator' | 'viewer';
export function lowerRole(a: Role, b: Role): Role;
export function safeText(text: string): string;          // no control characters, at most 1000
SqliteOperationStore.leaseHolder(nowMs: number): string | undefined;
interface ServerRecord { ...; keyPath: string | null; keySealed: Buffer | null }   // exactly one is set
```

- [ ] Failing tests: upgrading a version 1 database keeps its servers; a server needs exactly one kind of key; audit rows cannot be changed or deleted; `redact` hides URL-encoded and JSON-escaped secrets; six processes can open a new data folder at once; `leaseHolder` names the live owner and ignores an expired one
- [ ] Implement, run all tests, commit `feat(store): add access tables and harden start`

### Task 2: Encrypted secrets

**Files:** `packages/store/src/key-ring.ts` and its test

```ts
export class KeyRing {
  static open(db: Database, masterKeyFile: string): KeyRing;     // creates keys only for a database without any
  static recover(db: Database, masterKeyFile: string, recoveryKey: string): KeyRing;
  seal(plain: string, context: string): Buffer;
  unseal(sealed: Buffer, context: string): string;               // throws if the context or data differs
  createRecoveryKey(): string;                                   // replaces the previous one
}
```

- [ ] Failing tests: round trip; same text gives different output; wrong context or one changed byte throws; key file is `0600`; a key file others can read is refused; a lost or wrong master key throws and creates nothing; recovery works and makes a new master key; an old recovery key stops working after replacement
- [ ] Implement, commit `feat(store): encrypt secrets with a recoverable key`

### Task 3: Passwords and TOTP

**Files:** `apps/api/src/auth/{password,totp}.ts` and tests

```ts
export function hashPassword(password: string): Promise<string>;
export function verifyPassword(password: string, hash: string | null): Promise<boolean>; // same work when null
export function newTotpSecret(): string;                                   // base32
export function matchTotp(secret: string, code: string, nowMs: number, lastStep: number): number | null; // used step
export function otpauthUrl(email: string, secret: string): string;
```

- [ ] Failing tests: RFC 6238 SHA-1 values; one step of clock difference is accepted, two are not; a step at or before `lastStep` is refused
- [ ] Implement, commit `feat(api): add password hashing and TOTP`

### Task 4: Access and audit storage

**Files:** `packages/store/src/{access-store,audit-store}.ts` and tests

- [ ] Failing tests: only one first owner; emails ignore case; sessions, invites and tokens expire and are stored only as hashes; a token's role follows a lowered user role; removing a user ends sessions and tokens; last Owner is protected; a backup code works once; failures are counted per key and window; audit pages newest first
- [ ] Implement, commit `feat(store): add users, sessions, tokens and audit log`

### Task 5: API, setup and sign-in

**Files:** `apps/api/package.json`, `apps/api/src/{app,access,routes/session}.ts` and tests

- [ ] Failing tests: the Review Focus items, the full setup and sign-in flow, setup cannot be repeated, missing `config.access` stops the start, errors never contain the input
- [ ] Limits in 15 minutes: 5 wrong passwords per email and address, 20 per address, 10 wrong 2FA codes per user
- [ ] Implement, commit `feat(api): add setup, sign-in and 2FA`

### Task 6: Users, tokens, audit and recovery key

- [ ] Failing tests for each route, and the **access matrix**: every registered route is called as signed out, pending, each role, and a token of each role. A route that is missing from the matrix fails the test
- [ ] Implement, commit `feat(api): manage users, tokens and audit`

### Task 7: Server routes

- [ ] Failing tests: add stores the key encrypted and never returns it; a changed host key is refused; a Viewer is refused and audited
- [ ] Implement, commit `feat(api): add and check servers`

### Task 8: Start the API, recovery commands, docs

- [ ] `main.ts`: open the database, open keys, take the lease or exit 1 naming the holder, listen, renew every 10 s, exit if renewal fails, release on `SIGTERM`
- [ ] CLI: `dbpilot user reset <email>` prints an invite code. `dbpilot key recover` asks for the recovery key
- [ ] Run the real program end to end, update docs, commit `feat(api): run the controller`

## What this slice leaves out

| Item | Where |
|---|---|
| Web console, operation pages and their read routes | 0C |
| Worker, `markInterrupted`, idempotency keys | 1A, with the first changing operation |
| Projects and token scopes per cluster | Phase 1, when clusters exist |
| Encrypted controller backup | Phase 2 (FR-05) |
