# Deployment plan — installing the dbpilot CLI on a remote server

Scope: **installing the `dbpilot` CLI itself** onto an Ubuntu server (your
operator seat, later the managed-production manager shape). Installing and
managing *MongoDB* with dbpilot is the S06 slice, not this document.

References: [packaging](../docs/20-packaging-and-distribution.md),
[delivery plan](../docs/21-roadmap-and-milestones.md),
[testing strategy](../docs/19-testing-strategy.md),
[remote testing](../implementation-plan/testing-remote.md).

## 0. TL;DR

```sh
# On the target server (Ubuntu 24.04, as root via sudo):
curl -fsSL https://releases.example.com/dbpilot/install.sh | sudo bash

# Pinned, auditable (recommended for anything beyond a first look):
curl -fsSL https://releases.example.com/dbpilot/install.sh -o /tmp/dbpilot-install.sh
sha256sum /tmp/dbpilot-install.sh   # compare against the published checksum
sudo bash /tmp/dbpilot-install.sh --version 0.1.0
sudo -u "$USER" dbpilot init && sudo -u "$USER" dbpilot doctor
```

Replace `releases.example.com` with your real artifact host ( §2 ).
The version pin, checksums, and npm scope are placeholders until namespace
ownership is decided (docs/20).

## 1. What the installer does and does not do

`install/install.sh` is a reviewable ~350-line bash script. Design rules,
taken from docs/20:

| Does | Does not |
|---|---|
| Refuse non-Ubuntu / untested OS/arch (override: `DBPILOT_ALLOW_UNQUALIFIED=1`, never for qualification) | Never write `~/.dbpilot` — install-time state pollution is a hard failure |
| Ensure Node.js 26 LTS (`>=26 <27`), via NodeSource apt if missing | Never SSH, provision hosts, or touch credentials |
| Install one exact CLI version: `npm i -g <pkg>@<version>` or a sha256-verified release tarball | Never prompt when piped (`curl \| bash` implies `--yes`) |
| Verify: `dbpilot --version` matches the pin, `--help` exits 0, isolated `init`+`doctor` in a temp `DBPILOT_HOME` (cleaned up) | Never infer or retarget operator state; `init` stays an explicit operator step |
| `--check` (read-only health), `--uninstall` (removes CLI only, never state), `--dry-run` (prints the plan, changes nothing) | |

Operator commands on the server:

```sh
install.sh --version <x.y.z>      # exact pin (default resolves "latest" once, then pins)
install.sh --tarball <url|path> --checksum <sha256>  # air-gapped / reviewed tarball
install.sh --check                 # read-only verify, exit 0 healthy
install.sh --uninstall             # remove CLI only; ~/.dbpilot left alone
install.sh --dry-run               # print plan, change nothing
```

## 2. Release pipeline (maintainer side)

One immutable artifact per version. Suggested CI job on every version tag:

```
1. pnpm install --frozen-lockfile
2. pnpm typecheck && pnpm test
3. pnpm build
4. pnpm pack                       # tarball contains dist/**/*.js + docs only ("files" allowlist)
5. test the tarball in CLEAN pnpm AND npm prefixes (fresh container):
     npm install -g ./dbpilot-<v>.tgz
     dbpilot --version             # must equal <v>
     dbpilot --help                # exit 0, no state created
     DBPILOT_HOME=$(mktemp -d) dbpilot init && dbpilot doctor
     verify: no ~/.dbpilot created during install
6. compute sha256 of install.sh AND the tarball; sign both (cosign/gpg)
7. publish to npm (trusted publishing/provenance), upload tarball +
   install.sh + SHA256SUMS + signatures to the release host
8. tag + changelog entry + rollback note (previous known-good version)
```

Version independently per docs/20: CLI output schema, state schema, helper
protocol, backup format, release policy. A CLI reinstall never migrates
`~/.dbpilot`; state migration is a separate, explicit step with a compatible
snapshot (test: previous binary + snapshot → new binary, per docs/21 §packaging).

## 3. Hosting the installer

`curl | bash` trusts the URL **and** TLS **and** the host. Minimum bar:

- Serve `install.sh` over HTTPS only (HSTS), from infrastructure you control
  (release bucket/CDN + checksum file alongside, or GitHub release assets).
- Publish `SHA256SUMS` + a signature; document the "download → verify →
  run" path as the default (see TL;DR), pipe-to-shell as convenience.
- Pin the script per release (`.../dbpilot/0.1.0/install.sh` immutable);
  `.../latest/` may move but the versioned path must not.
- The script itself pins the CLI version the same way: `--version x.y.z`
  beats `latest` everywhere except first-look iteration.

Threat note: a compromised release host means arbitrary root. Mitigations —
immutable versioned paths, out-of-band checksum check, tarball `--checksum`
mode, and (planned) cosign signatures verified before `sudo bash`.

## 4. Server runbook (operator side)

**Target today:** Ubuntu 24.04 `amd64` (first qualification lane;
`arm64` after its CI matrix). 26.04 is CLI-installable but MongoDB-negative
until signed packages qualify — the installer warns, it does not block.

```sh
# 1. snapshot/backup the server if it already runs anything (provider snapshot)
# 2. install (pinned)
curl -fsSL https://releases.example.com/dbpilot/0.1.0/install.sh -o /tmp/dbpilot-install.sh
sha256sum /tmp/dbpilot-install.sh   # must match published SHA256SUMS
sudo bash /tmp/dbpilot-install.sh --version 0.1.0
# 3. verify (read-only, no state changes)
sudo bash /tmp/dbpilot-install.sh --check   # or: dbpilot --version && dbpilot --help
# 4. create operator state as the RUNTIME user (never as root unless root
#    is the documented runtime identity — installer refuses to do this for you)
sudo -u "$USER" dbpilot init
sudo -u "$USER" dbpilot doctor              # exit 0, healthy
```

Multi-operator rule: one runtime/state identity owns `~/.dbpilot`
(docs/05 §state); human + systemd invocations share it through an explicit
access policy. Never `sudo dbpilot init` as root and then operate as `$USER`
— ownership checks will (correctly) refuse.

## 5. Rollback

| Situation | Action |
|---|---|
| Bad CLI version, state untouched | `install.sh --uninstall --version <bad>` then reinstall the previous known-good version; `doctor` must return healthy |
| Install wrote state (installer bug — it must never) | treat as incident: preserve `~/.dbpilot`, reinstall previous version, `doctor`; file a bug |
| State schema newer than binary (downgrade path) | restore the compatible persisted-state snapshot taken before upgrade (docs/21), then `doctor` |
| Full retreat | `--uninstall` (state left alone by design) → `rm -rf ~/.dbpilot` only if the operator explicitly abandons the state (it holds inventory + journal) |

Keep the previous working tarball + its checksum until the new version
passes `--check` and `doctor` on the server.

## 6. Qualification gates before production use

From docs/19 + docs/21, adapted to the installer:

- [ ] Unit/contract suites green on the release commit (`pnpm test`).
- [ ] Tarball tested in clean pnpm **and** npm prefixes: exec bit, contents
      (`dist/**/*.js` only), prod dep tree, `--version` match, zero
      install-time state edits.
- [ ] Installer tested on clean 24.04 `amd64` **and** `arm64` VMs:
      fresh install, `--check`, `--uninstall` → reinstall, refusal on
      non-Ubuntu (or warn with override), Node 26 provisioning path.
- [ ] Real-VM qualification for the MongoDB lane you intend to use
      (installer alone does not qualify any DB lane).
- [ ] Release evidence recorded: slice/commit, UTC date, image/arch, Node +
      pnpm versions, tarball + script checksums, expected vs. actual.

Promote nothing on skipped or failed checks (testing-remote.md §5).
