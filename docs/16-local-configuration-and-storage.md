# 16 · Local configuration and storage

The standalone layout below also applies to the production manager's explicitly provisioned state directory. Use one restricted runtime/state identity for the authorized CLI and systemd jobs on that manager, as defined by the [manager state policy](05-cli-command-specification.md#state-and-concurrency).

Use `~/.dbpilot/` on qualified POSIX local hosts (or explicit absolute `DBPILOT_HOME` on local disk), with predictable locations for portable automation. Normalize home once before resolving paths. No implicit workspace config. Precedence: explicit validated CLI input > documented env overrides for location/format > `config.yaml` > defaults. Host identity is never overridden by generic config settings. Reject unknown schema versions and symlinked state directories/files that cross the trusted root. `init` creates missing entries and never resets history.

```text
~/.dbpilot/               0700
  config.yaml             0600: schemaVersion, output, ssh/health/retention defaults
  servers.yaml            0600: inventory and pinned identity
  data/dbpilot.sqlite     0600: migrations, operations/phase events, backup index
  logs/                   0700: bounded sanitized structured logs
  backups/                0700: committed encrypted archives and manifests
  snapshots/              0700: local config recovery snapshots, no secret material
```

Example allowlisted config keys: `output` (`text|json`), `ssh.connectTimeoutMs` (1000–30000), `metrics.intervalSeconds` (2–60), `health.diskWarnPercent` (50–95, below critical). Zod validates whole document after single-setting update, not just the patched key. Inventory uses [chapter 07](07-server-management.md)'s schema. Write YAML under a short process-safe local lock using exclusive same-directory temp, mode 0600, fsync, rename and parent sync; never break a lock solely based on age. DB stays on local disk, WAL mode, foreign keys and short busy timeout (2 s), no transaction held during SSH. Migrate transactionally, backup before destructive schema migration; reject newer schemas.

Under each server's optional `mongo` mapping, `credentialRef` is the operator reference. `monitorCredential`, `backupCredentials` and `restoreCredentials` are optional; the first is a `{user, authDb, credentialRef}` mapping and the latter two map validated database names to that shape. YAML also accepts a per-backup public recipient under a strict, schema-validated backup settings section; the private identity is an external reference. Do not infer missing monitor/backup identities from the operator reference. `config show` masks provider locators when they could reveal a local account or filesystem path.

| SQLite table | Key fields and indexes |
|---|---|
| `operations` | UUID primary key, nullable server UUID, alias snapshot, operation name/request digest, bounded safe input, state, timestamps, result/error codes, remote receipt locator; index `(server_id, started_at)` |
| `operation_events` | `(operation_id, sequence)` primary key, phase, timestamp and sanitized safe JSON; foreign key to operation, retain alongside parent |
| `backups` | Archive UUID, source/deployment IDs, optional source alias snapshot, location/locator, state, manifest digest, bytes, created/verified timestamps; index `(deployment_id, created_at)` |
| `operation_reservations` | One row per active deployment, bound to the owning operation ID; reconcile before release when the outcome is unknown |
| `monitor_samples`, `incidents`, `alert_events`, `alert_deliveries` | Manager-only bounded sample history, incident transitions, and outbox; unique event ID and event/destination delivery key. See [monitoring and Discord](28-built-in-monitoring-and-discord-alerts.md). |

Keep 30 days of terminal history (maximum 10,000 terminal rows, oldest first) and seven days/capped log rotations, preserving unresolved operations. Do not put backup content, key contents, passwords or historical metrics in SQLite. Credential references use OS-native stores (macOS Keychain, Linux Secret Service if available and unlocked) via an adapter qualified on each host. Headless use supports ephemeral hidden prompt or controlled FD/stdin input; for install retain a recoverable candidate in the operator's external vault or qualified credential store before dispatch. `--password-stdin` is for newly created application accounts; commands using multiple secrets must use an existing administrative credential reference so stdin isn't multiplexed implicitly. No secret values in env, config, shell history or diagnostics. Do not use a plaintext disk fallback. On local loss restore inventory and pins after independent verification; restore DB using SQLite online backup/consistent export, not single-file live WAL copies; restore credential access separately and verify referenced backups/receipts. Test simultaneous writes, disk-full, migration/rollback and vault unavailable paths.
