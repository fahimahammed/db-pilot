# 18 · Reliability and performance

One SSH connection per target per CLI invocation; no long-lived pool or daemon. Sequential mutation per host; bounded concurrency up to 4 hosts when a future batch read/diagnostic surface warrants it (initial CLI names one target). Default maximum 4 channels per target including driver/tunnel sockets during a single use case; qualify driver pool and monitoring socket behavior against this budget. Registration and offline commands do not construct SSH clients until needed. Size inventory for 500 hosts and operation history for 10,000 terminal entries without paging CLI startup through the whole database.

| Workload | Initial budget and cleanup |
|---|---|
| Local help/list | p95 cold help under 300 ms on declared CI runner, inventory listing under 750 ms for 500 entries; measure before tuning |
| Probe/metrics | 10 s TCP, 15 s SSH readiness, 10 s remote probe or 3 s sample; 5 s watch interval by default; no overlapping samples |
| APT and config | 20 min package deadline (document bounded override before release), 60 s service readiness; supervised child/operation timeout without interrupting critical package transitions if doing so risks corruption |
| Backup/restore | 2 h wall-clock default subject to measured workload and explicit non-secret configuration; 60 s stream inactivity only when no expected silent phase; 16 MiB memory budget for stream buffering per transfer, no full in-memory archive |
| Logs | Fixed line and byte caps for snapshots; follow streams incrementally, bounded parser buffer and explicit gap records |

Retry once or twice with exponential backoff+jitter on transient transport errors for idempotent reads, within outer deadline; no retry on auth, key mismatch, permissions, invariant failure or after dispatch of unverified mutation. Read timeout, remote exit signal, missing response and local disconnect are distinct evidence. Preserve mutation state on process exit; stale `running` becomes `unknown` after confirming local invocation is gone, not simply after elapsed time. A central cancellation controller closes channels, timers, driver sockets, SFTP and stdio pipes. For remote children use scoped cancellation where verified; closing SSH alone doesn't prove they stopped.

| Failure | Recovery behavior |
|---|---|
| Timeout/auth/key mismatch | Before dispatch no effect; display exact class, independently resolve changed key or key reference, rerun probe |
| Disconnect/reboot after dispatch | Report ID and exit 7. Compare boot ID, receipts, lock, desired state and config/hash; if still running do not resubmit |
| Repository unavailable/bad signature/lock | Abort before commit where possible; don't use stale fallback or delete locks; check approved repository and package-manager status |
| dpkg interrupted or disk full | Preserve package data, identify mount and phase; only an operator-authorized repair resolves package state; recheck secure unit startup afterward |
| Config/service failure | Restore known-good snapshot if permitted, verify previous profile; report both outcomes or leave service blocked if unsafe |
| Backup stream error | Leave unpublished partial data or clean it after confirming no owner; next attempt gets new ID |
| Restore failure | Report partial target and stop, never silently merge/retry; use isolated new DB for next attempt |

Operational history is a reconciliation aid, not an exactly-once guarantee. Use failure injection across phases, compare actual postconditions, and track p50/p95 latency and peak RSS under constrained bandwidth and slow consumers. Add pooling only with measured need.
