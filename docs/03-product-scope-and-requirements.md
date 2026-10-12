# 03 · Product scope and requirements

Only MongoDB Community **8.0.x and 9.0.x**; only genuine Ubuntu **24.04 LTS and 26.04 LTS** for installation and management. `amd64` and `arm64` only after release qualification. The compatibility command may diagnose an unsupported host without modifying it. No fallback to another release, codename, architecture, distro, or distribution mechanism. MongoDB 7.0, 6.0 and other lines are rejected. Manage one package-owned `mongod.service` and standalone data directory per host; no implicit adoption, replica set orchestration, sharding, upgrades/downgrades, native firewall edits, or multi-instance installation.

| ID | Required capability | Acceptance criterion |
|---|---|---|
| FR-01 | Local inventory, preferences and history | Init is idempotent; alias resolves to one verified target, and local metadata survives restart. [08](08-server-management.md), [17](17-local-configuration-and-storage.md) |
| FR-02 | Native install, status and lifecycle | Signed exact-version plan and real authenticated readiness; unsupported tuples refuse before host mutation. [11](11-mongodb-installation-and-management.md) |
| FR-03 | Safe MongoDB settings | Reject unknown keys; restart, verify, and compensate failed changes without dropping access or data. [12](12-mongodb-configuration.md) |
| FR-04 | Database, accounts and stats | Create, list, inspect and manage scoped roles; preserve MongoDB auth database semantics. [13](13-database-management.md) |
| FR-05 | Metrics, logs, health | One-shot and watch, bounded log follow, explicit unavailable metrics. [14](14-metrics-and-monitoring.md), [16](16-logs-and-diagnostics.md) |
| FR-06 | Recoverable backups | Manual and scheduled logical archives, integrity and encryption, retention and empty-target restore. [15](15-backup-and-restore.md) |
| NFR-01 | SSH security and least privilege | Verify before authentication; no user-supplied remote shell program; no secrets in argv, history or diagnostics. [18](18-security-architecture.md) |
| NFR-02 | Automation and predictable failures | Noninteractive mode, versioned JSON, stable exit codes, bounded streams and auditable mutation states. [07](07-cli-user-experience.md), [19](19-reliability-and-performance.md) |

Standalone MVP exclusions: React, dashboard, Express/API, hosted control plane, persistent remote Node agent, Redis dependency, microservices, other engines, PITR, S3 integration, migration/cutover automation and background metric collection. Linux and macOS are primary local hosts; Windows via WSL2 initially. Production means qualified infrastructure and recovery drills, not guaranteed HA, RPO, RTO or 24/7 alerting.

The [remote-management and HA extension](28-remote-management-replica-set-and-recovery.md) adds [built-in periodic monitoring, connection checks and optional Discord delivery](29-built-in-monitoring-and-discord-alerts.md). [Autoscaling](30-future-autoscaling.md) is a separate future phase.
