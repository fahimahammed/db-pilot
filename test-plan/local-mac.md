# Testing S01 on your Mac (local) — step by step

Scope: `dbpilot init` + local `doctor` only. No server, no VM, no SSH.
Everything happens on your Mac, and everything is removable (see Step 5).

## Step 0 — what will be created on your Mac (so nothing surprises you)

| # | Path | Created by | What it is | Safe to delete? |
|---|---|---|---|---|
| 1 | `node_modules/` (inside the repo) | `pnpm install` | Third-party libraries (commander, zod, yaml…) | Yes — reinstall anytime with `pnpm install` |
| 2 | `dist/` (inside the repo) | `pnpm build` | Compiled CLI (`dist/cli/index.js` + friends) | Yes — rebuild anytime with `pnpm build` |
| 3 | `~/.dbpilot/` — ONLY if you run `dbpilot init` without `DBPILOT_HOME` set | `node dist/cli/index.js init` | Operator state: `config.yaml` + `servers.yaml` (both `0600`) | Yes — see Step 5 |
| 4 | Temp dirs under `/tmp` / `$TMPDIR` | `pnpm test` (auto) and the demo script | Throwaway `DBPILOT_HOME` copies used by tests | Auto-deleted (tests clean up; the demo uses `trap 'rm -rf'`) |
| 5 | pnpm global store (`~/Library/pnpm` or `~/.local/share/pnpm/store`) | first `pnpm install` ever on this Mac | Shared download cache for all pnpm projects | Yes, but shared — only remove if you quit pnpm entirely |

**Key point:** the test plan below always sets `DBPILOT_HOME` to a temp
directory, so your real `~/.dbpilot` (file #3) is **never touched** during
testing. If `~/.dbpilot` doesn't exist now, it won't exist after testing.

Check before you start (record this as your baseline):

```sh
ls -lad ~/.dbpilot 2>&1 || echo "no ~/.dbpilot (good baseline)"
cd /Users/fahimahammedfiroz/Projects/dbpilot
git status --short   # expect: clean
node --version       # expect: v26.x.y
pnpm --version       # expect: 12.18.0 (the pin in package.json)
```

---

## Step 1 — install dependencies (creates `node_modules/`)

```sh
cd /Users/fahimahammedfiroz/Projects/dbpilot
pnpm install --frozen-lockfile
```

**What happens:** pnpm reads `pnpm-lock.yaml` and downloads the exact
pinned libraries into `node_modules/` inside the repo. Nothing is installed
outside the repo except the shared pnpm download cache (table row #5).
**Why `--frozen-lockfile`:** refuses to silently change versions — same
commit always gives the same libraries.

Verify: `ls node_modules | head` should list `commander`, `yaml`, `zod`,
`vitest`, etc.

## Step 2 — typecheck (creates nothing)

```sh
pnpm typecheck
```

**What happens:** the TypeScript compiler checks every file for type errors
and prints nothing on success. No files are written.
**Why first:** catches whole classes of bugs in seconds, before running
anything.

## Step 3 — run the automated tests (creates temp dirs, auto-deleted)

```sh
pnpm test
```

**What happens:** Vitest runs `tests/s01.test.ts` — 12 cases. Each case
creates its own throwaway home with `mkdtemp` (under your Mac's temp
folder), runs `init`/`doctor` against it, asserts exit codes / modes /
bytes, then deletes it in `afterEach`. Your `~/.dbpilot` is never used.

Expected output:

```
 ✓ tests/s01.test.ts (12 tests)
 Test Files  1 passed (1)
      Tests  12 passed (12)
```

**What the 12 cases prove** (one line each):

1. Fresh `init` → exit `0`, home `0700`, both YAML files `0600`, one
   schema-v1 JSON envelope, clean stderr.
2. Second `init` → exit `0`, files byte-identical, reports `unchanged`.
3. 3× concurrent `init` → all exit `0`, follow-up `doctor` healthy (an
   interrupted write can never leave a half-written file: exclusive temp
   file + atomic rename).
4. Relative `DBPILOT_HOME` → exit `2` (`USAGE_ERROR`), nothing created.
5. `config.yaml` chmodded to `0644` + `init` → exit `6` (`UNSAFE_STATE`),
   bytes untouched.
6. Malformed YAML / `schemaVersion: 2` + `init` → exit `6` both times.
7. `config.yaml` replaced by a symlink + `init` → exit `6`, symlink target
   untouched (installer never writes through links).
8. `doctor` before `init` → exit `8`, `ok:false` + `STATE_MISSING`, nothing
   created on disk.
9. `doctor` after `init` → exit `0`, `healthy:true`, 4 passing checks.
10. `doctor` with unsafe permissions → exit `8`, bytes untouched.
11. `--help` / `--version` with zero state → exit `0`, no state dir created.
12. Text mode → human-readable lines on stdout, empty stderr.

## Step 4 — build + run the canonical S01 demo (creates `dist/` + one temp dir)

```sh
pnpm build   # compiles src/ → dist/ (table row #2). Creates dist/cli/index.js, the actual binary entry.
```

Then the exact gate from `implementation-plan/testing.md`. Copy-paste as one
block — the subshell + `trap` guarantees the temp dir is removed even if a
step fails:

```sh
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  export DBPILOT_HOME="$tmp/state"   # ← all state stays inside this temp dir

  node dist/cli/index.js --help
  node dist/cli/index.js --version
  test ! -e "$DBPILOT_HOME"          # prove: no state exists yet
  node dist/cli/index.js init --output json
  cp "$DBPILOT_HOME/config.yaml" "$tmp/config.before"
  cp "$DBPILOT_HOME/servers.yaml" "$tmp/servers.before"
  node dist/cli/index.js init --output json     # rerun — must be safe
  cmp "$tmp/config.before" "$DBPILOT_HOME/config.yaml"     # byte-identical
  cmp "$tmp/servers.before" "$DBPILOT_HOME/servers.yaml"   # byte-identical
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

**What you should see:** `--help` text, `0.1.0`, two JSON envelopes with
`"ok":true` (first says `"created"`, second says `"unchanged"`), and a final
`doctor` envelope with `"healthy":true` and 4 `"ok":true` checks. Every
command exits `0`. The `cmp` lines print nothing (identical = silent pass).

**What was created during this block:** only `$tmp/state/` (the temp
`DBPILOT_HOME`) — deleted by the `trap` when the subshell exits. Verify:
after the block, `ls /tmp` shows no leftover `tmp.XXXXXXXX` dir from it.

### Refusal probes (same disposable style)

```sh
# doctor before init → exit 8, and nothing created
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js doctor --output json; echo "exit=$? (want 8)"
test ! -e "$DBPILOT_HOME" && echo "no state created (good)"
rm -rf "$(dirname "$DBPILOT_HOME")"

# relative home → exit 2
export DBPILOT_HOME="relative/state"
node dist/cli/index.js init --output json; echo "exit=$? (want 2)"

# unsafe permissions → exit 6, bytes preserved
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js init >/dev/null
chmod 644 "$DBPILOT_HOME/config.yaml"
sha256sum "$DBPILOT_HOME/config.yaml" > /tmp/before.sha
node dist/cli/index.js init --output json; echo "exit=$? (want 6)"
sha256sum -c /tmp/before.sha && echo "bytes preserved (good)"
rm -rf "$DBPILOT_HOME"
```

---

## Step 5 — remove everything from your Mac (full cleanup)

Run these in order. Each line is independent — skip what doesn't apply.

```sh
# 5a. Remove operator state created during manual experiments (if any).
#     The scripted tests above never touch this; only remove if YOU ran
#     `dbpilot init` without DBPILOT_HOME set.
ls -lad ~/.dbpilot 2>/dev/null && rm -rf ~/.dbpilot && echo "removed ~/.dbpilot"

# 5b. Remove build output (regenerable with `pnpm build`).
cd /Users/fahimahammedfiroz/Projects/dbpilot
rm -rf dist && echo "removed dist/"

# 5c. Remove installed dependencies (regenerable with `pnpm install`).
rm -rf node_modules && echo "removed node_modules/"

# 5d. Remove any stray temp state from interrupted manual runs.
rm -rf /tmp/dbpilot-* /tmp/tmp.* 2>/dev/null; echo "cleaned /tmp leftovers"

# 5e. (Optional, nuclear) Remove the pnpm download cache too.
#     Only do this if you are quitting pnpm entirely — it is shared by ALL
#     pnpm projects on this Mac and will just re-download on next install.
# pnpm store path   # shows where yours lives
# rm -rf "$(pnpm store path)"
```

**Verify the cleanup:**

```sh
cd /Users/fahimahammedfiroz/Projects/dbpilot
git status --short   # expect: only source-tracked files, no dist/, no node_modules/
ls -lad ~/.dbpilot 2>&1 || echo "no ~/.dbpilot (clean)"
ls dist node_modules 2>&1  # expect: "No such file or directory" for both
```

After Step 5 the repo is back to pure source: `src/`, `tests/`,
`install/`, `docs/`, configs, and lockfile. Re-running Steps 1–4 from
scratch must reproduce the same green results — that reproducibility is
itself part of the S01 gate.
