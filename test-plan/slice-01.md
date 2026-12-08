# Slice 01 test plan — Initialize and verify local state

Scope: `dbpilot init` + local `doctor` only (implementation-plan S01).
No VM, SSH, SQLite, MongoDB, or credentials are involved in this slice.

## 1. Automated checks (CI / any machine)

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

Expected: all green. `tests/s01.test.ts` covers:

| # | Case | Expects |
|---|---|---|
| 1 | `init` on a fresh home | exit `0`, home `0700`, both YAML files `0600`, one schema-v1 JSON envelope, clean stderr |
| 2 | `init` rerun | exit `0`, byte-identical files, `config`/`servers: unchanged` |
| 3 | 3× concurrent `init` | all exit `0`, follow-up `doctor` healthy (no partial YAML) |
| 4 | Relative `DBPILOT_HOME` | exit `2`, `USAGE_ERROR`, no state created |
| 5 | `config.yaml` at `0644` + `init` | exit `6` `UNSAFE_STATE`, bytes untouched |
| 6 | Malformed YAML / `schemaVersion: 2` + `init` | exit `6` in both cases |
| 7 | `config.yaml` symlinked at existing target + `init` | exit `6`, symlink target bytes untouched |
| 8 | `doctor` before `init` | exit `8`, `ok:false` + `STATE_MISSING`, nothing created on disk |
| 9 | `doctor` after `init` | exit `0`, `healthy:true`, 4 passing checks |
| 10 | `doctor` with unsafe perms | exit `8`, bytes untouched |
| 11 | `--help` / `--version` with no state | exit `0`, no state dir created |
| 12 | Text mode | human-readable lines on stdout, empty stderr |

## 2. Clean-checkout demo (local shell)

The canonical S01 gate from `implementation-plan/testing.md`:

```sh
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  export DBPILOT_HOME="$tmp/state"

  node dist/cli/index.js --help
  node dist/cli/index.js --version
  test ! -e "$DBPILOT_HOME"
  node dist/cli/index.js init --output json
  cp "$DBPILOT_HOME/config.yaml" "$tmp/config.before"
  cp "$DBPILOT_HOME/servers.yaml" "$tmp/servers.before"
  node dist/cli/index.js init --output json
  cmp "$tmp/config.before" "$DBPILOT_HOME/config.yaml"
  cmp "$tmp/servers.before" "$DBPILOT_HOME/servers.yaml"
  node -e '
    const { statSync } = require("node:fs");
    const home = process.env.DBPILOT_HOME;
    for (const [path, expected] of [[home, 0o700],
      [`${home}/config.yaml`, 0o600], [`${home}/servers.yaml`, 0o600]]) {
      if ((statSync(path).mode & 0o777) !== expected) throw Error(`Wrong mode: ${path}`);
    }
  '
  node dist/cli/index.js doctor --output json
)
```

Pass criteria: `init` and `doctor` exit `0`; each JSON invocation emits
exactly one schema-v1 success envelope; `doctor` reports healthy local state.

Extra refusal probes (same subshell style):

```sh
# doctor before init → exit 8, no state created
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js doctor --output json; echo "exit=$? (want 8)"
test ! -e "$DBPILOT_HOME"

# relative home → exit 2
export DBPILOT_HOME="relative/state"
node dist/cli/index.js init --output json; echo "exit=$? (want 2)"

# unsafe permissions → exit 6, bytes preserved
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js init >/dev/null
chmod 644 "$DBPILOT_HOME/config.yaml"
sha256sum "$DBPILOT_HOME/config.yaml" > /tmp/before.sha
node dist/cli/index.js init --output json; echo "exit=$? (want 6)"
sha256sum -c /tmp/before.sha
```

## 3. Remote-server testing (no local Linux)

Per `implementation-plan/testing-remote.md`: S01 runs **entirely on the
`dev` host** (your remote Linux build machine). No VM, no SSH, no `lab-01`.

1. **Provision/rebuild `dev`** (any supported Ubuntu, record OS/arch):
   confirm the rebuild via image ID, then connect over SSH.

2. **Set up the repo on `dev`:**

   ```sh
   node --version   # must satisfy >=26 <27
   pnpm --version   # must match packageManager pin in package.json
   git clone <dbpilot-url> dbpilot
   cd dbpilot
   pnpm install --frozen-lockfile
   pnpm typecheck && pnpm test && pnpm build
   ```

3. **Run the S01 gate on `dev`** — the exact block from section 2 above,
   with `DBPILOT_HOME` pointed at a temp dir (this isolates the demo from
   any real state on `dev`):

   ```sh
   (
     set -eu
     tmp=$(mktemp -d)
     trap 'rm -rf "$tmp"' EXIT
     export DBPILOT_HOME="$tmp/state"
     node dist/cli/index.js init --output json
     node dist/cli/index.js doctor --output json
   )
   ```

   Then repeat the refusal probes (doctor-before-init → `8`, relative
   home → `2`, unsafe perms → `6` with `sha256sum` pre/post comparison).

4. **Concurrency / interruption on `dev`** (the spec requires both):
   concurrent inits are covered by automated case 3; for an interrupted
   publish, run `init` under a tight timeout or kill it mid-write and
   confirm the next `init` + `doctor` converge on readable, schema-valid
   state with no partially published YAML:

   ```sh
   export DBPILOT_HOME="$(mktemp -d)/state"
   timeout -s KILL 0.05 node dist/cli/index.js init --output json || true
   node dist/cli/index.js init --output json   # exit 0
   node dist/cli/index.js doctor --output json # exit 0, healthy
   ```

   (Whether the kill lands mid-write is timing-dependent; the invariant
   being checked is *never a half-written file*: exclusive temp +
   atomic rename guarantees this by construction.)

5. **Record the evidence bundle** (per `testing-remote.md` §6):
   slice ID (`S01`), commit, UTC date, `dev` OS/arch, Node/pnpm versions,
   command/fixture, expected vs. actual, pass/fail. No server patch/FCV,
   package suite, or VM image fields apply to S01 — record them as N/A.

Do **not** provision `lab-01` or any HA host for this slice.
