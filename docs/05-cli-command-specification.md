# 05 · CLI, state and execution contracts

## Commands

Command handlers parse and render; typed core services own policy, execution, verification and error classification. `<target>` means a deployment alias unless the command is explicitly `server`; in HA a member-changing operation also requires `--member <host-alias>`. No implicit production target. `--help` and `--version` work without initialization or network. Exact flags below are the target interface; release only the qualified subset.

| Group | Commands and behavior |
|---|---|
| Local state | `init`; `doctor [target]`; `config show`; `config set <key> <value>` for allowlisted non-secret preferences. `doctor` with a target adds read-only checks. |
| Server | `server add <host-alias> --host <dns-or-ip> --user <user> [--port 22] [--ssh-key <path>] [--host-key <fingerprint>]`; `list`, `info`, `health`, `test-connection`, `connect` (fixed verified probe, no shell), `trust rotate`, `remove` (metadata only, requires typed confirmation and no active deployment references). |
| MongoDB | `mongodb versions`; `compatibility <host-alias> --version <line>`; `install <target> --host <host-alias> --version <line> [--patch <patch>]`; `status`, `info`, `start`, `stop`, `restart`, `uninstall`; `mongodb config` supports `show`, `validate`, `backup` and `set` for a target, with `--set key=value` for allowlisted changes. Config backup stores restricted original bytes on host, reports only ID and digest. |
| Replica set | `replica create <target> --set-name <name> --member <host-alias>... --version <line>`; `replica status <target>`; `replica replace <target> --member <old> --with <new>`; `replica step-down <target>`, `replica patch <target> --patch <patch>`. No forced option. |
| Database | `database list <target>`; `create <target> <db> --collection <name>`; `collections` and `stats <target> <db>`; `users <target> --auth-db <db>`; `user create` and `user delete` take `<target> <name> --auth-db <db>`, with app role on create and typed `<db>.<name>` confirmation on delete; `uri <target> <db>` prints a passwordless template. |
| Metrics and logs | `metrics` subcommands: `server`, `mongodb`, `cpu`, `memory`, `disk`, `network`, `connections`, `operations`, each taking `<target>`; `metrics watch <target> [--interval <s>] [--count <n>]`; `logs server` and `logs mongodb` take `<target> [--lines <n>] [--since <time>]`; `logs mongodb <target> --follow`; `diagnostics <target>` aggregates safe summaries, no raw logs by default. |
| Backup and recovery | `backup create <target> --database <db> [--quiesced]`; `backup list <target>`; `backup inspect <backup-id>`; `backup import --manifest <reference>`; `backup restore <target> --backup <id> --target-db <db>`; `backup schedule <target> --database <db> --daily [--at <HH:MM>]`, also `--show` or `--disable`; `backup cancel <run-id>` requests cancellation. See [backup contracts](14-backup-and-restore.md). |
| Monitoring and alerts | `monitoring` subcommands: `check`, `connections`, `status`, `history`, `enable`, `disable`, each taking `<target>`; `alerts discord` supports `configure`, `test`, `enable`, `disable`; `alerts status`; `alerts events --target <target>`. See [monitoring contracts](28-built-in-monitoring-and-discord-alerts.md). |
| Operations | `operations list [target]`, `inspect <id>` (local), `reconcile <target> <id>` (observe authoritative evidence; may update local journal, never replay an unknown write). |

Use Commander + Zod schemas. Validate alias, hostname/IP, port, usernames, patch and names as distinct types before I/O. App DB/collection mutation names are a conservative bounded ASCII subset (letters, digits, underscore and hyphen, starting alphanumeric); reject reserved/system namespaces and database case conflicts. MongoDB database creation creates a first collection, because an empty selected DB is not necessarily persisted. Use explicit BSON command arguments, bounded authorized list/cursor operations and on-demand `dbStats`; no dynamic `mongosh` evaluation. List users without credential data; app roles are `read` or `readWrite` on the selected DB. Reserve service and admin identities. `authSource` is explicit; application credentials use a hidden prompt or bounded explicit `--password-stdin` for creation, never shell arguments.

### Operator examples

```sh
dbpilot init
dbpilot server add production-01 --host mongo-1.internal --user ubuntu --ssh-key ~/.ssh/id_ed25519
dbpilot mongodb compatibility production-01 --version 8.0 --output json
dbpilot mongodb install app-db --host production-01 --version 8.0
dbpilot metrics watch app-db --interval 5
dbpilot monitoring connections app-db
dbpilot backup create app-db --database myapp
dbpilot alerts discord configure
dbpilot alerts discord test
dbpilot alerts discord enable
```

The example `install` only creates a plan; applying it requires the returned plan ID. Commands that operate on database data use a deployment alias (`app-db`), while inventory and compatibility commands use a host alias (`production-01`). Webhook configuration accepts protected input, never a secret in the command line.

## Output and confirmation

- Results go to stdout; progress and redacted diagnostics go to stderr. Text uses labels as well as color. `--output json` emits one versioned envelope; follow/watch emit NDJSON with sequence and a final outcome when stdout is open. JSON and non-TTY invocations never prompt. Support `--quiet`, `--verbose`, `--debug`, `--no-color` and `--no-interaction`; debug still excludes raw secret-bearing input/output.
- Envelope fields: `schemaVersion`, `ok`, `command`, nullable `operationId`, `data`, `warnings`, optional `error:{code,message,phase,hint,retryable}`. Missing observations use null and a reason, never zero. Sanitize host text before terminal rendering.
- Side-effectful lifecycle changes, replica changes, restore and schedule changes are plan-first. To apply unattended, require `--apply --plan-id <id>` and `--confirm <subject>` for disruptive changes (deployment alias or `<target>/<db>` for restore). The short-lived plan binds deployment identity, action, effective payload, compatibility policy and relevant observed revision. Recheck before mutation. Backup creation/cancel, user create/delete and other explicit non-plan commands still journal changes and require documented subject confirmation where destructive.

| Exit | Meaning |
|---:|---|
| 0 / 1 / 2 / 3 | Success (including no-op) / definite failure / invalid usage or missing consent / target not found |
| 4 / 5 / 6 | Unqualified or unavailable prerequisite / pre-effect transport or host identity failure / pre-effect permission, drift or contention |
| 7 / 8 | Partial or unknown outcome requiring reconciliation / completed health check with critical result |
| 130 / 143 | Signal honored with known outcome; exit 7 takes precedence if effects are uncertain |

## State and concurrency

Use `~/.dbpilot` in local mode and an explicitly provisioned private state directory on the manager. Directory `0700`, secret-free config and inventory YAML `0600`, local SQLite WAL for short transactions, sanitized rotating Pino logs, protected encrypted artifacts and plan files. The runtime account owns the directory; authorized human and systemd invocations use that same state identity through a documented access policy. Bound schema parsing, protect against symlink substitution, use atomic writes, and back up SQLite with a consistent online backup. Reject unknown schema versions. Record credential references only (interactive OS credentials or externally provisioned headless secrets/systemd encrypted credentials); separate credentials by purpose, with no plaintext disk fallback.

Inventory host: immutable UUID, alias, endpoint, SSH user and key/agent reference, verified SHA-256 host key and last observed facts. Deployment: immutable ID, topology, host IDs, MongoDB endpoint/set name, expected version policy and scoped credential refs. Never silently retarget aliases; optional OpenSSH import accepts only supported literal fields and exact `known_hosts` matches. Rotation requires an independently verified replacement key. SQLite: operation intents/phase events, backup catalog, bounded samples, incidents and delivery outbox. Keep unresolved operations until classified; start with 30 days of terminal audit retention (cap 10,000 operations).

Implement `src/cli` for parsing/rendering, `src/core` for services and typed ports, `src/adapters` for SSH, APT/systemd, MongoDB, SQLite, backup storage and Discord, and a composition root for wiring. `core` does not depend on Commander, a shell template, or an adapter library. Registry entries declare input/result schemas, privilege, time and stream bounds, retry class and postcondition. Defer general engine/plugin abstractions until another engine has concrete requirements.

Persist intent **before** dispatch. Managed deployments use one authoritative manager and a durable, exclusive per-deployment reservation shared by CLI, scheduler and restore jobs for host/service, topology and data mutations and backup runs. Reserve in a short SQLite transaction; do not keep that transaction open during remote work. A remote helper also locks the host for local mutations and records a durable receipt. Release reservations only after verifying a terminal outcome; loss of process, network or elapsed time is not proof of termination. After manager loss, independently fence the former manager before activating a replacement; reconstruct outstanding state from receipts and observation. Application traffic cannot be fenced by this lock; quiesced backup, restore and cutover require a separate application write fence.

Only the infrastructure adapter serializes typed fixed remote operations. No arbitrary shell interface, sudo shell or root execution of SFTP uploads. Require bounded framed output plus exit and postcondition evidence; maintain separate streams for archives and stderr. Retry transient reads within their deadline; never retry unknown mutations blindly. Propagate abort, close channels and MongoDB pools, and report `unknown` after a disconnect if the outcome is unproved. Initial budgets: 10 s TCP, 15 s SSH readiness, 10 s read probe; cap four concurrent targets and stream rather than buffering archives.
