# S01 cheat sheet — init + doctor (local Mac)

All commands run from repo root: `cd /Users/fahimahammedfiroz/Projects/dbpilot`
Rule: always set `DBPILOT_HOME` to a temp dir when testing, so `~/.dbpilot` is never touched.

## Setup (once per clean checkout)

```sh
pnpm install --frozen-lockfile   # creates node_modules/
pnpm typecheck                    # creates nothing, must print nothing (pass)
pnpm build                        # creates dist/cli/index.js (the binary)
```

## Everyday commands

```sh
export DBPILOT_HOME="$(mktemp -d)/state"   # disposable home for this shell

node dist/cli/index.js --help              # exit 0, no state I/O
node dist/cli/index.js --version           # exit 0, prints 0.1.0, no state I/O

node dist/cli/index.js init                # text mode, exit 0
node dist/cli/index.js init --output json  # JSON mode, exit 0, one v1 envelope
node dist/cli/index.js doctor              # text mode, exit 0 healthy / 8 critical
node dist/cli/index.js doctor --output json

ls -l "$DBPILOT_HOME"                      # want: drwx------ (0700)
stat -f "%Op %N" "$DBPILOT_HOME" "$DBPILOT_HOME"/*.yaml
# want: 0700 home, 0600 config.yaml + servers.yaml (macOS stat)
cat "$DBPILOT_HOME/config.yaml"            # want: schemaVersion: 1
cat "$DBPILOT_HOME/servers.yaml"           # want: schemaVersion: 1, servers: []
```

## Pass / fail in one glance

| Command / situation | Want exit | Want to see |
|---|---|---|
| `init` fresh home | `0` | `"created"`, or text `initialized` |
| `init` rerun | `0` | `"unchanged"`, files byte-identical (`cmp` silent) |
| `doctor` healthy | `0` | `healthy:true`, 4 checks `ok` |
| `doctor` before init | `8` | `ok:false`, `STATE_MISSING`, nothing created |
| `init` relative `DBPILOT_HOME` | `2` | `USAGE_ERROR`, nothing created |
| `init` unsafe perms (`chmod 644`) | `6` | `UNSAFE_STATE`, bytes unchanged (`sha256sum -c` passes) |
| `init` bad YAML / `schemaVersion: 2` | `6` | `UNSAFE_STATE`, bytes unchanged |
| `init` symlinked `config.yaml` | `6` | `UNSAFE_STATE`, link target unchanged |
| `doctor` unsafe perms | `8` | `ok:false`, bytes unchanged |
| `--help` / `--version`, no state | `0` | prints, no dir created |
| bad `--output yaml` | `2` | `USAGE_ERROR` on stdout, exit 2 |

## Copy-paste blocks

```sh
# Fresh gate (auto-cleaned subshell)
(
  set -eu; tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  export DBPILOT_HOME="$tmp/state"
  node dist/cli/index.js init --output json     # exit 0, "created"
  node dist/cli/index.js init --output json     # exit 0, "unchanged"
  node dist/cli/index.js doctor --output json   # exit 0, healthy:true
)

# doctor-before-init (want 8, nothing created)
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js doctor --output json; echo "exit=$? (want 8)"
test ! -e "$DBPILOT_HOME" && echo "no state created (good)"
rm -rf "$(dirname "$DBPILOT_HOME")"

# relative home (want 2)
export DBPILOT_HOME="relative/state"
node dist/cli/index.js init --output json; echo "exit=$? (want 2)"

# unsafe perms (want 6, bytes preserved)
export DBPILOT_HOME="$(mktemp -d)/state"
node dist/cli/index.js init >/dev/null
chmod 644 "$DBPILOT_HOME/config.yaml"
sha256sum "$DBPILOT_HOME/config.yaml" > /tmp/before.sha
node dist/cli/index.js init --output json; echo "exit=$? (want 6)"
sha256sum -c /tmp/before.sha
rm -rf "$DBPILOT_HOME"; unset DBPILOT_HOME
```

## Cleanup (back to pure source)

```sh
ls -lad ~/.dbpilot 2>/dev/null && rm -rf ~/.dbpilot   # only if YOU created it
cd /Users/fahimahammedfiroz/Projects/dbpilot
rm -rf dist node_modules
ls -lad ~/.dbpilot 2>&1 || echo "no ~/.dbpilot (clean)"
git status --short   # expect: no dist/, no node_modules/
```

JSON envelope shape (every `--output json` prints exactly one line):
`{"schemaVersion":1,"ok":true|false,"command":"init"|"doctor","operationId":null,"data":{...},"warnings":[][, "error":{code,message,phase,hint,retryable}]}`
