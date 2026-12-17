# Phase 0A Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a real VPS to dbpilot over SSH with a pinned host key, check that it is suitable, and run crash-safe operations recorded in SQLite.

**Architecture:** `packages/core` holds rules and interfaces with no I/O. `packages/store` implements storage in SQLite, and `packages/ssh` implements remote access. `apps/cli` connects them for developers until the API arrives in slice 0B.

**Tech Stack:** Node.js 26, TypeScript 7, pnpm 12, better-sqlite3 13.2, ssh2 1.17, Zod 4.6, Commander 15.1, Vitest 5.1.

**Spec:** [`dbpilot.md`](../../dbpilot.md), mainly sections 5.7, 8 and 9, FR-06, FR-07 and NFR-9.

## Global Constraints

- Node.js `>=26 <27`. pnpm is pinned through `packageManager`. No Docker is needed to build or test.
- TypeScript uses `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `erasableSyntaxOnly`. Node runs `.ts` files directly, so there is no build step in this slice.
- `packages/core` imports no SSH, HTTP or SQL code.
- SQLite runs in WAL mode with foreign keys on and `busy_timeout = 5000`. No transaction stays open during an SSH call.
- Only one changing operation per cluster at a time.
- A lost connection is never treated as success and never blindly retried.
- Secrets never appear in command arguments, logs or stored errors. Private keys are stored as a file path, never as content.
- This slice only **reads** from servers. It changes nothing on them.
- Supported target: Ubuntu 24.04 on `amd64`. Kernels 6.19 to 7.0.13 are blocked.
- dbpilot runs on a control VPS with Ubuntu 24.04. Code may be written and unit-tested on a PC.
- State folder is `~/.dbpilot`, or `DBPILOT_DATA_DIR`. Folder mode is `0700` and file mode is `0600`.

## Review Focus

1. A second dbpilot is started by accident: it must exit with a clear message and leave the first one's operations alone. *(Task 3)*
2. The server accepts SSH but a command hangs: it must time out, not wait forever. *(Task 5)*
3. The same operation is requested twice quickly: the second gets "cluster busy", not a duplicate run. *(Task 3)*
4. A server returns empty, huge or strange output: preflight must block with a reason, not crash or pass. *(Tasks 5 and 6)*
5. An error message from a server contains a secret: it must be hidden before it is stored. *(Task 4)*

## File Structure

| File | Responsibility |
|---|---|
| `package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `vitest.config.ts` | Workspace setup |
| `packages/core/src/operation.ts` | Statuses, allowed changes, shared types, errors |
| `packages/core/src/ports.ts` | `OperationStore` and `RemoteSession` interfaces |
| `packages/core/src/redact.ts` | Hides secrets in text |
| `packages/core/src/runner.ts` | Runs and resumes operations |
| `packages/core/src/preflight.ts` | Reads server facts and applies the rules |
| `packages/store/src/database.ts` | Opens SQLite, sets options, applies migrations |
| `packages/store/src/operation-store.ts` | Operations, steps, controller lease |
| `packages/store/src/server-store.ts` | Saved servers |
| `packages/ssh/src/ssh.ts` | Fingerprints, pinned connection, commands |
| `apps/cli/src/main.ts` | `server add`, `server list`, `server check` |

Each package has an `src/index.ts` that exports its public names, and `"exports": "./src/index.ts"`. Package names are `@dbpilot/core`, `@dbpilot/store`, `@dbpilot/ssh` and `@dbpilot/cli`. Tests sit next to the code as `*.test.ts`.

---

### Task 1: Workspace and operation rules

**Files:**
- Create: the four workspace files, `.node-version` (content `26`), `packages/core/package.json`, `packages/core/src/{index,operation,ports,redact}.ts`
- Test: `packages/core/src/__tests__/operation.test.ts`, `packages/core/src/__tests__/redact.test.ts`

**Interfaces:**
- Produces:

```ts
export type OperationStatus =
  | 'planned' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'needs_operator' | 'cancelled';
export type StepStatus = 'pending' | 'running' | 'done' | 'failed';
export function canTransition(from: OperationStatus, to: OperationStatus): boolean;

export interface OperationRecord {
  id: string; clusterId: string; type: string; status: OperationStatus;
  requestedBy: string; error: string | null;
  steps: { key: string; status: StepStatus }[];
}
export interface NewOperation {
  id: string; clusterId: string; type: string; requestedBy: string; stepKeys: string[];
}
export class ConnectionLostError extends Error {}
export class ClusterBusyError extends Error {}
export class HostKeyMismatchError extends Error {}

export interface OperationStore {
  create(op: NewOperation): void;
  get(id: string): OperationRecord;               // throws if missing
  setStatus(id: string, to: OperationStatus, error?: string): void;
  setStep(id: string, key: string, status: StepStatus): void;
  markInterrupted(): string[];                    // running -> unknown, returns ids
}
export interface RemoteSession {
  exec(command: string, opts: { timeoutMs: number }):
    Promise<{ code: number; stdout: string; stderr: string }>;
  close(): void;
}
export function redact(text: string, secrets: readonly string[]): string;
```

- [ ] **Step 1: Create the workspace files**

`package.json`: `"private": true`, `"type": "module"`, `"packageManager": "pnpm@12.18.0"`, `"engines": { "node": ">=26 <27" }`, and scripts `test` = `vitest run`, `typecheck` = `tsc -p .`, `dbpilot` = `node apps/cli/src/main.ts`.

`pnpm-workspace.yaml`:

```yaml
packages: ["packages/*", "apps/*"]
allowBuilds:
  better-sqlite3: true
  ssh2: false
  cpu-features: false
```

`tsconfig.json` compiler options: the strict options from Global Constraints, plus `target: ES2024`, `module: NodeNext`, `noEmit: true`, `allowImportingTsExtensions: true`, `skipLibCheck: true`, `types: ["node"]`. Relative imports use the `.ts` ending.

- [ ] **Step 2: Write the failing tests**

```ts
test.each([
  ['planned', 'running'], ['planned', 'cancelled'],
  ['running', 'succeeded'], ['running', 'failed'], ['running', 'unknown'],
  ['unknown', 'running'], ['unknown', 'needs_operator'],
  ['failed', 'running'], ['needs_operator', 'running'],
] as const)('allows %s -> %s', (from, to) => expect(canTransition(from, to)).toBe(true));

test.each([
  ['succeeded', 'running'], ['cancelled', 'running'],
  ['unknown', 'succeeded'], ['planned', 'succeeded'],
] as const)('refuses %s -> %s', (from, to) => expect(canTransition(from, to)).toBe(false));

test('redact hides every copy of each secret', () => {
  expect(redact('pw=abc123 again abc123', ['abc123'])).toBe('pw=[hidden] again [hidden]');
});
test('redact ignores empty secrets', () => expect(redact('hello', [''])).toBe('hello'));
test('redact hides the longest secret first', () => {
  expect(redact('abc123', ['abc', 'abc123'])).toBe('[hidden]');
});
```

- [ ] **Step 3: Run** `pnpm install && pnpm test`. Expected: FAIL, modules not found.
- [ ] **Step 4: Implement** the types, `canTransition` as a lookup table containing exactly the nine allowed pairs, and `redact`.
- [ ] **Step 5: Run** `pnpm test && pnpm typecheck`. Expected: PASS with no type errors.
- [ ] **Step 6: Commit** `feat(core): add workspace and operation rules`

---

### Task 2: SQLite database

**Files:**
- Create: `packages/store/package.json`, `packages/store/src/{index,database}.ts`
- Test: `packages/store/src/__tests__/database.test.ts`

**Interfaces:**
- Produces: `openDatabase(dataDir: string): Database` (the `better-sqlite3` type). It creates `<dataDir>/dbpilot.db` and applies migrations.

- [ ] **Step 1: Write the failing tests**, using a new temporary folder for each:

```ts
test('uses safe settings', () => {
  const db = openDatabase(dir);
  expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
});
test('folder and file are private', () => {
  openDatabase(dir);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, 'dbpilot.db')).mode & 0o777).toBe(0o600);
});
test('opening twice keeps data and does not repeat migrations', () => {
  openDatabase(dir).close();
  expect(openDatabase(dir).pragma('user_version', { simple: true })).toBe(1);
});
test('refuses a database from a newer dbpilot', () => {
  const db = openDatabase(dir); db.pragma('user_version = 999'); db.close();
  expect(() => openDatabase(dir)).toThrow(/newer version/);
});
```

Also test `does not migrate under a running controller`: set `user_version` back to 0 in a database whose `controller_lease` row expires in the future. `openDatabase(dir)` throws `/another controller is running/` and `user_version` is still 0. With an expired lease, the guard lets it continue.

- [ ] **Step 2: Run** `pnpm test packages/store`. Expected: FAIL.
- [ ] **Step 3: Implement** `openDatabase`. Migrations are an ordered array of SQL strings. Each runs in its own transaction and then raises `user_version`. Before applying a waiting migration to an existing database, check `controller_lease` (if the table exists) and refuse while the lease is live. Export the guard as `assertNoLiveLease(db: Database, nowMs: number): void`, so the test can call it directly for the expired case. Migration 1:

```sql
CREATE TABLE servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL,
  username TEXT NOT NULL, key_path TEXT NOT NULL, host_key TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE TABLE operations (
  id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
  requested_by TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX one_active_operation ON operations (cluster_id)
  WHERE status IN ('running', 'unknown', 'needs_operator');
CREATE TABLE operation_steps (
  operation_id TEXT NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
  position INTEGER NOT NULL, key TEXT NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY (operation_id, key)
) STRICT;
CREATE TABLE controller_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
```

- [ ] **Step 4: Run** `pnpm test packages/store`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(store): open SQLite with migrations`

---

### Task 3: Operation storage, cluster lock and controller lease

**Files:**
- Create: `packages/store/src/operation-store.ts`
- Test: `packages/store/src/__tests__/operation-store.test.ts`

**Interfaces:**
- Consumes: `OperationStore`, `canTransition`, `ClusterBusyError`, `openDatabase`
- Produces: `class SqliteOperationStore implements OperationStore` with `constructor(db: Database)`, plus
  `acquireLease(owner: string, nowMs: number, ttlMs: number): boolean`, which also renews for the same owner, and `releaseLease(owner: string): void`.

- [ ] **Step 1: Write the failing tests.** The helper `newOp(id, clusterId)` creates an operation with steps `['a', 'b']`.

```ts
test('steps keep their order', () => {
  store.create(newOp('1', 'c1'));
  expect(store.get('1').steps).toEqual([
    { key: 'a', status: 'pending' }, { key: 'b', status: 'pending' }]);
});
test('a second running operation on the same cluster is refused', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c1'));
  store.setStatus('1', 'running');
  expect(() => store.setStatus('2', 'running')).toThrow(ClusterBusyError);
  expect(store.get('2').status).toBe('planned');
});
test('an unknown operation still blocks the cluster', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c1'));
  store.setStatus('1', 'running'); store.setStatus('1', 'unknown');
  expect(() => store.setStatus('2', 'running')).toThrow(ClusterBusyError);
});
test('other clusters are not blocked', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c2'));
  store.setStatus('1', 'running');
  expect(() => store.setStatus('2', 'running')).not.toThrow();
});
test('refuses a status change that is not allowed', () => {
  store.create(newOp('1', 'c1'));
  expect(() => store.setStatus('1', 'succeeded')).toThrow(/planned.*succeeded/);
});
test('markInterrupted changes only running operations', () => {
  store.create(newOp('1', 'c1')); store.create(newOp('2', 'c2'));
  store.setStatus('1', 'running');
  expect(store.markInterrupted()).toEqual(['1']);
  expect(store.get('1').status).toBe('unknown');
  expect(store.get('2').status).toBe('planned');
});
test('only one controller holds the lease until it expires', () => {
  expect(store.acquireLease('A', 0, 30_000)).toBe(true);
  expect(store.acquireLease('B', 29_999, 30_000)).toBe(false);
  expect(store.acquireLease('A', 20_000, 30_000)).toBe(true);
  expect(store.acquireLease('B', 49_999, 30_000)).toBe(false);
  expect(store.acquireLease('B', 50_000, 30_000)).toBe(true);
});
```

- [ ] **Step 2: Run** `pnpm test operation-store`. Expected: FAIL.
- [ ] **Step 3: Implement the store.** Every method is one `immediate` transaction. Let the unique index decide conflicts, and turn its constraint error into `ClusterBusyError`. A change to `running` clears `error`.
- [ ] **Step 4: Run** `pnpm test operation-store`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(store): add operations, cluster lock and lease`

---

### Task 4: Operation runner that survives crashes

**Files:**
- Create: `packages/core/src/runner.ts`
- Test: `packages/core/src/__tests__/runner.test.ts`, using an in-memory `OperationStore` in `packages/core/src/testing.ts`

**Interfaces:**
- Consumes: `OperationStore`, `ConnectionLostError`, `redact`
- Produces:

```ts
export interface Step {
  key: string;
  run(): Promise<void>;
  check(): Promise<'done' | 'not_done' | 'unsure'>;   // reads real state, changes nothing
}
export function runOperation(
  store: OperationStore, id: string, steps: readonly Step[], secrets: readonly string[],
): Promise<OperationStatus>;
```

- [ ] **Step 1: Write the failing tests.** `fakeStep(key, { run, checks })` counts calls in `step.runs` and returns the values in `checks` in order.

| Test name | Setup | Assertions |
|---|---|---|
| `runs steps in order and verifies each` | `a` and `b`, checks `['done']` | Result `succeeded`, order `a, b`, all steps `done` |
| `fails when a step ran but did not work` | `a` checks `['not_done']` | Result `failed`, error contains `a`, `b.runs` is 0 |
| `lost connection becomes unknown` | `a.run` throws `ConnectionLostError` | Result `unknown`, `b.runs` is 0 |
| `resume skips a step that really finished` | Status `unknown`, `a` is `running`, `a` checks `['done']` | Result `succeeded`, `a.runs` is 0 |
| `resume repeats a step that did not finish` | Same, `a` checks `['not_done', 'done']` | Result `succeeded`, `a.runs` is 1 |
| `resume stops when unsure` | Same, `a` checks `['unsure']` | Result `needs_operator`, `a.runs` is 0 |
| `resume stays unknown while the server is unreachable` | Same, `a.check` throws `ConnectionLostError` | Result `unknown`, `a.runs` is 0 |
| `retry after failure continues from the failed step` | Status `failed`, `a` `done`, `b` `failed`, `b` checks `['not_done', 'done']` | Result `succeeded`, `a.runs` is 0, `b.runs` is 1 |
| `secrets are hidden in stored errors` | `a.run` throws `Error('bad pw s3cret')`, secrets `['s3cret']` | Stored error contains `[hidden]` and not `s3cret` |
| `refuses steps that do not match the stored plan` | Stored `a, b`, given `a, c` | Rejects with `/plan/`, and nothing runs |

- [ ] **Step 2: Run** `pnpm test runner`. Expected: FAIL.
- [ ] **Step 3: Implement `runOperation`** with this algorithm.

> **Changed after review:** the code sets `running` **first**, so a second resume is refused before it can change anything. It then checks every step stored as `running` or `failed` before running it. The results in the table above are unchanged. `setStep` works only while the operation is `running`.

```text
verify step keys equal the stored keys, in order
if status is 'unknown':
    resolve the step marked 'running' first, using check():
      done     -> mark step done
      not_done -> mark step pending
      unsure   -> set 'needs_operator' and return
      ConnectionLostError -> return 'unknown' without changes
set status 'running'
for each step not 'done':
    if its stored status is 'failed': check(); if done, mark done and continue;
      if unsure, set 'unknown' then 'needs_operator' and return
    mark step 'running' (saved before run)
    run(), then check()
    done -> mark 'done'
    not_done -> mark step 'failed', set operation 'failed' with the step key, return
    unsure -> set 'unknown' then 'needs_operator', return
    ConnectionLostError -> set 'unknown', return (step stays 'running')
    any other error -> mark step 'failed', set 'failed' with redacted message, return
set 'succeeded'
```

- [ ] **Step 4: Run** `pnpm test runner`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add resumable operation runner`

---

### Task 5: SSH with a pinned host key

**Files:**
- Create: `packages/ssh/package.json`, `packages/ssh/src/{index,ssh}.ts`
- Test: `packages/ssh/src/__tests__/ssh.test.ts`, using an `ssh2.Server` on `127.0.0.1` with a key from `ssh2.utils.generateKeyPairSync('ed25519')`

**Interfaces:**
- Consumes: `RemoteSession`, `ConnectionLostError`, `HostKeyMismatchError`
- Produces:

```ts
export interface SshTarget { host: string; port: number; username: string; privateKey: string }
export function fingerprint(hostKey: Buffer): string;   // 'SHA256:...' without '=' padding
export function scanHostKey(t: { host: string; port: number }): Promise<string>;
export function openSsh(t: SshTarget, expectedFingerprint: string): Promise<RemoteSession>;
```

- [ ] **Step 1: Write the failing tests**

| Test name | Assertions |
|---|---|
| `scanHostKey returns the fingerprint without logging in` | Matches `fingerprint(publicKey)`, and the server saw 0 login attempts |
| `connects when the fingerprint matches` | `exec('echo hi')` gives `{ code: 0, stdout: 'hi\n', stderr: '' }` |
| `refuses a changed host key before login` | Rejects with `HostKeyMismatchError`, and the server saw 0 login attempts |
| `returns a non-zero exit code without throwing` | `code` is 3 |
| `times out a hanging command` | With `timeoutMs: 200`, rejects with `ConnectionLostError` in under 2 s |
| `reports a connection dropped during a command` | Server closes the socket. Rejects with `ConnectionLostError` |
| `stops reading output above 1 MiB` | Rejects with `/output limit/` |
| `gives up on an unreachable server` | A TCP server that never answers. Rejects with `/timed out/` within 16 s |

- [ ] **Step 2: Run** `pnpm test ssh`. Expected: FAIL.
- [ ] **Step 3: Implement** with `ssh2`. Use `readyTimeout: 15_000`, no agent forwarding and no password login. Limit server host key types, in this order, to `ssh-ed25519`, `ecdsa-sha2-nistp256`, `rsa-sha2-512`. `scanHostKey` uses a `hostVerifier` that records the key and returns `false`. A timed-out command closes the whole connection, because the command may still be running on the server.
- [ ] **Step 4: Run** `pnpm test ssh`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ssh): connect with pinned host keys`

---

### Task 6: Server preflight

**Files:**
- Create: `packages/core/src/preflight.ts`
- Test: `packages/core/src/__tests__/preflight.test.ts`

**Interfaces:**
- Consumes: `RemoteSession`
- Produces:

```ts
export interface HostFacts {
  osId: string; osVersion: string; arch: string; kernel: string; hasAvx: boolean;
  memoryMb: number; diskFreeGb: number; filesystem: string;
  clockSynced: boolean; mongoInstalled: boolean; sudoWorks: boolean;
}
export interface Finding { code: string; level: 'block' | 'warn'; message: string }
export function collectFacts(session: RemoteSession): Promise<HostFacts>;
export function evaluatePreflight(facts: HostFacts): Finding[];   // empty means ready
```

Commands are constants and take no user input:

| Fact | Command |
|---|---|
| OS | `cat /etc/os-release` |
| Architecture, kernel | `uname -m`, `uname -r` |
| AVX | `grep -c -w avx /proc/cpuinfo` (exit code 1 means none) |
| Memory | `cat /proc/meminfo`, field `MemTotal` |
| Kernels that can start after a reboot | `ls -1 /boot`, names `vmlinuz-*`. Any kernel in the unsafe range blocks |
| Disk, filesystem | `df -PT -BM /var/lib/mongodb 2>/dev/null \|\| df -PT -BM /var/lib` |
| Clock | `timedatectl show -p NTPSynchronized --value` |
| MongoDB present | `command -v mongod` |
| Sudo | `sudo -n true` |

- [ ] **Step 1: Write the failing tests.** `good` is Ubuntu 24.04, `x86_64`, kernel `6.8.0-50-generic`, AVX, 4096 MB, 40 GB, `xfs`, synced clock, no MongoDB, sudo works.

```ts
test('a good server has no findings', () => expect(evaluatePreflight(good)).toEqual([]));

test.each([
  [{ osVersion: '26.04' }, 'os', 'block'],
  [{ osId: 'debian' }, 'os', 'block'],
  [{ arch: 'aarch64' }, 'arch', 'warn'],
  [{ arch: 'riscv64' }, 'arch', 'block'],
  [{ hasAvx: false }, 'avx', 'block'],
  [{ kernel: '6.19.0-1-generic' }, 'kernel', 'block'],
  [{ kernel: '7.0.0-14-generic' }, 'kernel', 'block'],
  [{ kernel: '7.0.0-1021-aws' }, 'kernel', 'block'],
  [{ kernel: '7.0.13' }, 'kernel', 'block'],
  [{ kernel: 'strange' }, 'kernel', 'block'],
  [{ memoryMb: 1800 }, 'memory', 'block'],
  [{ memoryMb: 3000 }, 'memory', 'warn'],
  [{ diskFreeGb: 9 }, 'disk', 'block'],
  [{ filesystem: 'ext4' }, 'filesystem', 'warn'],
  [{ filesystem: 'btrfs' }, 'filesystem', 'block'],
  [{ clockSynced: false }, 'clock', 'block'],
  [{ mongoInstalled: true }, 'mongodb', 'block'],
  [{ sudoWorks: false }, 'sudo', 'block'],
] as const)('%o gives %s %s', (change, code, level) => {
  expect(evaluatePreflight({ ...good, ...change })).toEqual([
    expect.objectContaining({ code, level })]);
});
test.each(['6.18.9', '7.0.14', '6.8.0-50-generic', '6.8.0-1073-aws'])('kernel %s is allowed', (kernel) =>
  expect(evaluatePreflight({ ...good, kernel })).toEqual([]));
test('aarch64 does not need AVX', () =>
  expect(evaluatePreflight({ ...good, arch: 'aarch64', hasAvx: false }).map(f => f.code)).toEqual(['arch']));
```

Memory blocks below 1900 MB and warns below 3800 MB. Disk blocks below 10 GB.

Also test `collectFacts` with a fake session: `reads a real Ubuntu 24.04 server` gives exactly `good`, and `empty output fails clearly` rejects with `/could not read/` naming the fact.

- [ ] **Step 2: Run** `pnpm test preflight`. Expected: FAIL.
- [ ] **Step 3: Implement** both functions. Use a 10 s timeout per command. Every message says what is wrong and how to fix it.
- [ ] **Step 4: Run** `pnpm test preflight`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add server preflight checks`

---

### Task 7: Developer CLI and test on a real VPS

**Files:**
- Create: `packages/store/src/server-store.ts`, `apps/cli/package.json`, `apps/cli/src/{main,commands}.ts`
- Test: `packages/store/src/__tests__/server-store.test.ts`, `apps/cli/src/__tests__/commands.test.ts`

**Interfaces:**
- Consumes: everything above
- Produces:

```ts
export interface ServerRecord {
  id: string; name: string; host: string; port: number;
  username: string; keyPath: string; hostKey: string;
}
export class ServerStore {
  constructor(db: Database);
  add(s: ServerRecord): void;               // throws /already exists/ on a duplicate name
  list(): ServerRecord[];                   // sorted by name
  getByName(name: string): ServerRecord;    // throws /not found/
}
```

Commands return an exit code and take their dependencies as arguments, so tests need no terminal or network.

| Command | Behaviour | Exit code |
|---|---|---|
| `server add --name --host [--port 22] --user --key` | Scans the key, shows the fingerprint, asks `Does this match your server? (yes/no)`, logs in, saves | 0 saved, 1 refused or failed |
| `server list` | Name, host, fingerprint | 0 |
| `server check <name>` | Connects with the saved fingerprint and prints findings | 0 ready or warnings only, 2 blocked, 1 error |

- [ ] **Step 1: Write the failing tests**

| Test name | Assertions |
|---|---|
| `add saves only after "yes"` | `yes` saves one server. `no`, empty and `y` save nothing and exit 1 |
| `add saves nothing when login fails` | Exit 1, and the list is empty |
| `add refuses a key file others can read` | File mode `0644` gives exit 1 and a message containing `chmod 600` |
| `add checks names` | `db1` is accepted. `DB 1`, `../x` and an empty name are refused (`^[a-z][a-z0-9-]{0,31}$`) |
| `check reports a changed host key` | Exit 1, message contains `host key changed` and `provider's console` |
| `check exits 2 when blocked` | Exit 2, and the finding's message is printed |
| `the private key is never stored or printed` | The key's content is in neither the output nor the database file |

- [ ] **Step 2: Run** `pnpm test cli server-store`. Expected: FAIL.
- [ ] **Step 3: Implement** the store, the commands and `main.ts` with Commander.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Test by hand** from the control VPS against one database VPS: run 0.1 to 0.5 from [Part B0](../05-human-testing-guide.md#b0-phase-0-servers--1-vps) and fill in the test record.
- [ ] **Step 6: Update** the *Target* labels for section D in `docs/04-setup-guide.md` and the status in `docs/README.md`.
- [ ] **Step 7: Commit** `feat(cli): add and check servers`

---

## What this slice leaves out

| Item | Where it goes |
|---|---|
| API, login, roles, audit log, secret encryption | Slice 0B |
| Web console | Slice 0C |
| Long-running worker that uses the lease, `markInterrupted` and runner | Slice 1A, with the first changing operation |
| Any change to a server, including the Go helper | Slice 1A |
| Checks between servers: private network, placement | Slice 3A |

## Finished when

- [ ] All tests and type checks pass
- [ ] Human tests 0.1 to 0.5 pass on a real VPS
- [ ] The runner tests prove that a stop during any step resumes safely
