# Session summary — S01 implementation + installer + deployment docs

Date: 2026-12-09 (UTC+6, Asia/Dhaka local)
Repo: `/Users/fahimahammedfiroz/Projects/dbpilot`
Branch state: new untracked work (package, src, tests, install, test-plan, sessions); `source/` untouched reference; `implementation-plan/` gitignored.

## 1. What was requested (in order)

1. Read `implementation-plan` + docs, implement **only S01** (Initialize and verify local state), then write the slice-1 test plan under `test-plan/` including remote-server testing.
2. Build a remote-server installation system (`curl -fsSL …/install.sh | sudo bash`) + a deployment plan.
3. "How to deploy now" — immediate actionable steps.
4. Full deployment-steps doc covering domain + server setup with reasons (domain: `get-dbpilot.fahimahammed.tech`).
5. Detailed DNS setup; rewrite deployment steps beginner-friendly.
6. Mac-local S01 testing guide: what gets created on the Mac during testing, and how to remove everything.
7. This file: chat summary in `sessions/<sessionid>.md`.

## 2. What was delivered

### S01 — Initialize and verify local state (done, gated green)

New root package (CLI lives at repo root per plan; `source/` left untouched):

- `package.json` — name `dbpilot` v0.1.0, `bin: dist/cli/index.js`, `engines: node >=26 <27`, `packageManager: pnpm@12.18.0`, scripts `build`/`typecheck`/`test`, deps commander/yaml/zod, `files` allowlist (`dist/**/*.js` + docs + installer).
- `tsconfig.json` (strict, NodeNext ESM, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `useUnknownInCatchVariables`), `tsconfig.build.json` (rootDir `src` → `dist`), `vitest.config.ts`.
- `src/cli → src/core → src/adapters` layering: `run.ts` (composition root, exit mapping, stdout/stderr separation, `exitOverride`), `output.ts` (schema-v1 JSON envelope / labeled text), `state.ts` (`init`), `doctor.ts` (read-only local doctor), `home.ts` (`~/.dbpilot` vs absolute `DBPILOT_HOME`), `schemas.ts` (v1 Zod schemas, modes, YAML bounds), `fs-state.ts` (trust/ownership/mode checks, exclusive-temp atomic publish, symlink refusal, realpath canonicalization).
- Key behaviors: rerun-safe `init` (byte preservation, mode/permission/schema refusal instead of overwrite); `doctor` unhealthy → `ok:false` + specific code + exit 8; `--help`/`--version` do zero state I/O; invalid `--output` → exit 2.
- `tests/s01.test.ts` — 12 cases (fresh init, rerun, 3× concurrent, relative HOME, unsafe perms, malformed/newer YAML, symlink target, doctor-before/after/critical, help/version, text-vs-stderr). **12/12 passing**; typecheck + build clean; canonical `testing.md` demo block verified manually (init→rerun→doctor, modes 700/600/600).
- `test-plan/slice-01.md` — automated matrix, local demo + refusal probes, remote-`dev`-host section (setup, S01 gate, concurrency/interruption, evidence bundle; no `lab-01`).
- `test-plan/local-mac.md` — what testing creates on the Mac (table: `node_modules/`, `dist/`, `~/.dbpilot` only if misused, temp dirs, pnpm cache), step-by-step local run, full cleanup procedure with verification block. Empirically confirmed tests leave no `~/.dbpilot`.

### Remote installer + deployment docs (done, tested)

- `install/install.sh` (~380 lines bash) — Ubuntu gate (24.04 qualified lane), Node 26 ensure, exact-pin registry mode + `--tarball`+mandatory-`--checksum` mode, self-verification (`--version` match, isolated temp-HOME `init`+`doctor`), state-pollution guard (installer creating `~/.dbpilot` = hard failure), `--check`/`--uninstall`/`--dry-run`. Header wired to `https://get-dbpilot.fahimahammed.tech` (`/install.sh` latest, `/<version>/…` immutable). Tested: syntax, help, 3 refusal paths, full tarball install → verify → check → uninstall → dry-run (2 real bugs found/fixed: PATH-under-sudo, trap-variable scoping).
- `install/DEPLOY.md` — beginner-friendly A–Z: jargon cheat-sheet, Step 0 prerequisites checklist, Step 1 Mac build, Step 2 detailed DNS (where DNS lives, exact A-record fields, 3 classic traps, `dig` verification), Step 3 release-host nginx+certbot+HSTS, Step 4 publish + verify, Step 5 target-server prep + snapshot, Step 6 install (tarball mode — **npm registry mode noted as unavailable until `dbpilot` is published**), Step 7 `init` as runtime user, Steps 8–10 evidence/rollback/next-release, troubleshooting table, copy-paste command index.
- `install/DEPLOYMENT.md` — retained as maintainer background (pipeline, hosting threat notes).

## 3. Key decisions / judgment calls

- Unhealthy `doctor` emits `ok:false` with the specific failure code (e.g. `STATE_MISSING`) + exit 8, per docs 05/06 treating completed-with-critical as a failure result with partial checks in `data`.
- macOS `/tmp`+`/var` → `/private/*` symlinks: adapter canonicalizes via `realpath` on nearest existing ancestor but still refuses a symlinked home itself or symlinked state files.
- Tarball mode as the real deploy path because npm scope/namespace is undecided and `dbpilot@0.1.0` is unpublished; registry instructions kept for post-publish.
- `init` refuses (never silently repairs) pre-existing wrong-mode dirs; concurrent `init` converges via exclusive-create + identical-default short-circuit.

## 4. Open items / next steps

- **User action:** DNS `A` record for `get-dbpilot` → release host; release-host nginx + certbot; publish `/0.1.0/` files; provision fresh Ubuntu 24.04 target; run Step 6–8 of `install/DEPLOY.md`.
- **Later (project):** decide npm scope, publish to registry, add signatures (cosign/gpg); then registry-mode install becomes the default.
- **Later (slices):** S02 (server enrollment) is the next implementation slice; installer + deploy docs already anticipate it (no changes needed to S01).

## 5. Verification status at session end

- `pnpm typecheck` ✅ · `pnpm build` ✅ · `pnpm test` 12/12 ✅ · `bash -n install/install.sh` ✅ · canonical demo block ✅ · no stray `~/.dbpilot` ✅.

## 6. Manual S01 local test — copy-paste commands

Run from the repo root (`cd /Users/fahimahammedfiroz/Projects/dbpilot`).
Full narrative version: `test-plan/local-mac.md`.

```sh
# --- setup: dependencies, checks, build ---
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test          # expect: 12 passed
pnpm build         # produces dist/cli/index.js

# --- baseline: confirm no real state exists ---
ls -lad ~/.dbpilot 2>&1 || echo "no ~/.dbpilot (good baseline)"

# --- S01 gate (testing.md canonical block; temp home, auto-cleaned) ---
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

# --- refusal probes: doctor-before-init (want exit 8, nothing created) ---
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js doctor --output json; echo "exit=$? (want 8)"
test ! -e "$DBPILOT_HOME" && echo "no state created (good)"
rm -rf "$(dirname "$DBPILOT_HOME")"

# --- refusal probes: relative HOME (want exit 2) ---
export DBPILOT_HOME="relative/state"
node dist/cli/index.js init --output json; echo "exit=$? (want 2)"

# --- refusal probes: unsafe perms (want exit 6, bytes preserved) ---
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js init >/dev/null
chmod 644 "$DBPILOT_HOME/config.yaml"
sha256sum "$DBPILOT_HOME/config.yaml" > /tmp/before.sha
node dist/cli/index.js init --output json; echo "exit=$? (want 6)"
sha256sum -c /tmp/before.sha && echo "bytes preserved (good)"
rm -rf "$DBPILOT_HOME"

# --- text mode + stdout/stderr separation ---
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js init; echo "init exit=$? (want 0)"
node dist/cli/index.js doctor; echo "doctor exit=$? (want 0, healthy)"
rm -rf "$DBPILOT_HOME"; unset DBPILOT_HOME

# --- cleanup: remove everything testing created ---
cd /Users/fahimahammedfiroz/Projects/dbpilot
ls -lad ~/.dbpilot 2>/dev/null && rm -rf ~/.dbpilot && echo "removed ~/.dbpilot"
rm -rf dist && echo "removed dist/"
rm -rf node_modules && echo "removed node_modules/"
ls -lad ~/.dbpilot 2>&1 || echo "no ~/.dbpilot (clean)"
ls dist node_modules 2>&1  # expect: No such file or directory
```

Pass criteria: `init` + `doctor` exit `0` with one schema-v1 JSON envelope
each; rerun byte-identical; modes `700/600/600`; refusals exit `8` / `2` /
`6` with zero state mutation; cleanup leaves pure source only.
