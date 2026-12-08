# 28 · Built-in monitoring and Discord alerts

The management host uses opt-in systemd one-shot jobs for collection and notification dispatch. Monitoring and Discord delivery have independent switches. Operators can use checks, history and incidents with Discord disabled. A separate heartbeat checker can alert if the manager itself stops working. No agent on MongoDB hosts or external metrics stack is required.

```mermaid
flowchart LR
    Timer["Manager systemd timers"] --> Probe["MongoDB TLS and verified SSH checks"]
    Probe --> Rules["Scoped health and topology incident rules"]
    Rules --> Events[("Local SQLite events and outbox")]
    Ops["Manual and scheduled operations"] --> Events
    Events --> CLI["dbpilot status, connections, history and events"]
    Events --> Sender["Independent Discord dispatcher"]
    Policy["Global and deployment delivery settings"] --> Sender
    Sender --> Discord["Discord webhook when enabled"]
    Probe -.-> Heartbeat["External stale-job checker"]
    Ops -.-> Heartbeat
```

## Monitoring and connection checks

| Signal | Source and interpretation |
|---|---|
| Host | Verified SSH: parsed OS, systemd service state, uptime, CPU, effective memory, filesystem/inode capacity, device I/O, NIC rates. Read bounded `journalctl` records and allowlisted MongoDB file logs separately; support rotation-aware follow and never assume journal access. |
| MongoDB connection | Report DNS → TCP → TLS/identity → authentication → `ping` separately, plus verified replica set and selectable primary where applicable. Label vantage point: manager reachability isn't proof of the application route. Optionally provision an app-network probe with its own read-only account. |
| Usage | `serverStatus` bounded to required sections: connections `current`/`available` and supported counters such as `totalCreated`; memory and `opcounters`. Monitor identity can use qualified `clusterMonitor`; no fallback to an admin credential. `dbStats` only on demand. |
| Replication | Verify expected set identity and combine coherent member/peer evidence for role, membership/version, reachable votes, lag, and oplog window. Conflicting or unavailable observations remain unknown. |
| Job health | Backup freshness, most recent committed off-host artifact, last verified restore, poll age, queued/failed deliveries and timer state. Archive integrity is separate from restore/application validation. |

Rate calculations use deltas and monotonic elapsed time. CPU: use `/proc/stat` totals excluding duplicate guest time; report `100 × (Δtotal − Δidle − Δiowait)/Δtotal`. Memory: `MemTotal − MemAvailable`; capacity: `df` for relevant mounts. Disk throughput is `Δsectors × 512 / elapsed seconds` in bytes/s; do not sum partitions with their parent device. `/proc/net/dev` uses Δbytes/s by interface. MongoDB `opcounters` differences are labeled operations, not queries/s; connection creation uses `totalCreated` deltas. Mark rates unavailable on warm-up, restart, decreasing counters or invalid intervals; distinguish stale and unknown from zero. Use `current / (current + available)` for capacity only when both fields are valid and the denominator is positive. Avoid per-client session collection.

On-demand watch defaults to 5 s and reuses its invocation's connections; no background work when closed. Managed polling starts at 30 s for MongoDB topology/reachability and 60 s for host/resource checks, with bounded probe deadlines, no overlap and a four-target concurrency cap. Retain up to seven days of samples with a row/byte cap. Default incidents open after two consecutive failures and resolve after two healthy samples. Capacity threshold example: ≥80% for three samples; clear below 70% for two samples. Verified transitions can emit immediately. Baseline initial topology and identify observations after gaps; polling can miss short elections. External heartbeat tracks **completed monitor cycles** and **successful off-host backup runs** separately; its alerts must remain independent of the manager.

## Event contract

Persist stable ID, schema version, safe deployment/member alias, type/severity, distinct occurrence/observation time when known, reason and next action, optional operation/incident ID. Common operation producer for manual and scheduled jobs; write event and intended delivery atomically with the local journal/incident update. Resolve remote outcomes from durable evidence; SQLite cannot transact with the host. Deduplicate by operation ID + phase, or deployment/rule + incident generation. Send transitions rather than repeated identical samples.

| Family | Events and proof |
|---|---|
| Backup | `backup.initialized`, `.started`, `.succeeded`, `.failed`, `.canceled`, `.unknown`, `.overdue`; start needs execution evidence, success needs verified committed artifact/manifest, canceled needs confirmed termination. |
| Restore/recovery | `recovery.started`, `.succeeded`, `.failed`, `.canceled`, `.unknown`, `.verified`; completion is separate from successful rehearsal or application validation; expose partial status. |
| Primary/failover | `primary.unreachable`, `primary.down`, `primary.changed`, `failover.completed`, `quorum.lost`, `quorum.restored`; a failed path is not proof of a down primary. Confirm down via corroborated host/peer evidence and change via a known old→new transition in the same set. Confirm a writable new primary via the deployment profile; group role-change/completion in one notification where simultaneous, tag planned stepdowns. |
| Replica | `replica.added`, `.ready`, `.updated`, `.removed`, `.lagging`, `.recovered`; check actual membership/config, separate joined from caught up, alert on verified unexpected drift. |
| Connection/host | `connection.failed`, `.recovered`, `connections.saturated`, `.normal`, `disk.pressure`, `certificate.expiring`, `monitor.stale`, `.recovered`, `service.degraded`, `.recovered`; track incident cause (auth, DNS, network, TLS, service or capacity) and resolve only on fresh evidence. |
| Operations | `operation.failed`, `.unknown`, `config.applied`, `.rolled_back`, `maintenance.started`, `.completed`; preserve history, suppress redundant generic notifications for the same incident. |

## Discord and operator controls

- `monitoring check|connections|status|history <target>` inspects or probes; `monitoring enable|disable <target>` controls periodic observations only (manual and backup events still exist).
- `alerts discord configure [--webhook-stdin]` stores a protected secret reference, not the URL. `alerts discord test` explicitly sends one marked test even if automatic deliveries are off. `alerts status` and `alerts events --target <target>` show policy, backlog/age and redacted event history.
- `alerts discord enable|disable [--target <target>]`: global master **off by default**, optional per-target override (master off always wins). On enable, all important categories are on by default; optional category/severity filters. On disable, suppress unsent automatic notifications for that scope, report any already in-flight request that can't be recalled, and refuse new dispatches using serialized destination policy/dispatch checks. Re-enable sends future events only. The receive-side channel is separate from external heartbeat delivery; document who configures the external switch.

Use only canonical Discord HTTPS incoming-webhook endpoints and allowed path, no redirects, short bounded requests, `allowed_mentions` disabled, and `wait=true` for confirmation. Treat URL/token as secret in all logs, state and diagnostics. An independent SQLite outbox dispatcher leases rows and deduplicates enqueue by event/destination; respect `429`/`Retry-After` (or `retry_after`), retry transient failures with jitter for up to 24 h, and stop permanent 4xx with a redacted hint. Retried ambiguous responses can duplicate delivered Discord messages; include the stable event ID. Delivery failure never changes the DB or backup result. Test webhook interruption and global/target suppression using a fake adapter before live tests.
