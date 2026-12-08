# dbpilot requirements

`dbpilot` is a planned CLI for operators who manage MongoDB Community on existing Ubuntu hosts. The first release targets one standalone `mongod` per host. A later production phase adds three-member replica sets managed from an operator-controlled Ubuntu server. The [full specification](docs/README.md) defines the detailed contracts and release gates.

## Supported platforms

- Target native Ubuntu 24.04 LTS and 26.04 LTS with MongoDB Community 8.0.x or 9.0.x on `amd64` or `arm64`. Support each OS, architecture, and patch combination only after checking signed official APT packages and qualifying it in real Ubuntu VMs. Reject unqualified combinations before changing the host; never fall back to another distro, release, or package source.
- Qualify Ubuntu 24.04 + MongoDB 8.0 on `amd64` first. As of the [2026-12-08 review](docs/24-source-register.md), the official Ubuntu 26.04 APT feed did not list MongoDB 8.0 server packages. Keep that combination blocked until eligible packages are available and qualified. No patch has been qualified yet.
- Target Linux and macOS for the local CLI. Consider Windows through WSL2 after Linux qualification.

## Standalone release

| Area | Requirement |
|---|---|
| Inventory and SSH | Enroll operator-provisioned hosts under unique aliases. Verify host keys out of band before authenticating. Registration and compatibility checks are read-only on the target. |
| MongoDB lifecycle | Install an exact patch from signed APT repositories. Manage the package-owned `mongod.service`, verify authenticated readiness, roll back failed configuration changes, and preserve data on uninstall. |
| Database access | Create, list, and inspect databases and collections; manage scoped application users with an explicit authentication database; generate passwordless URI templates. Keep standalone MongoDB bound to loopback by default. The CLI uses a temporary SSH tunnel; remote applications need a separately provisioned connection path. |
| Diagnostics | Provide on-demand host and database checks, connection and resource metrics, bounded logs, and watch mode. Report missing and stale observations explicitly. |
| Backups and restores | Create compressed, encrypted logical archives of one application database at a time with qualified MongoDB Database Tools. Label live dumps best-effort unless the operator has fenced writes. Verify archive integrity and provenance before restoring to an empty, isolated target; validate indexes, representative records, and application connectivity. |

See the [CLI commands](docs/05-cli-command-specification.md), [installation policy](docs/10-mongodb-installation-and-management.md), [standalone connectivity](docs/26-database-connectivity.md), and [recovery contract](docs/14-backup-and-restore.md).

## Security and automation

- Use fixed, typed remote operations and a constrained, root-owned helper for privileged work. Separate SSH, operator, application, monitoring, backup, and restore credentials. Store secret references only; keep secrets out of arguments, logs, and diagnostics.
- Use explicit targets and short-lived plans for disruptive changes. Journal intent before execution, verify results, and reconcile partial or unknown outcomes before retrying. Serialize deployment changes and backup runs across the CLI and scheduler.
- Support noninteractive automation with stable exit codes, versioned JSON results, and NDJSON for streams. Keep local settings and inventory in protected files under `~/.dbpilot/` by default; use SQLite for journals, backup metadata, and monitoring state.

## Managed production phase

- Use three voting, data-bearing members on private networks with stable DNS, verified TLS, and member authentication. MongoDB owns elections. Applications connect directly using a replica-set URI and must be able to reach every advertised member. Losing quorum stops normal writes; test primary loss and application recovery with the same URI.
- Use one authoritative Ubuntu manager for maintenance, scheduled backups, and opt-in periodic monitoring. Keep encrypted production backups and recovery materials independently accessible. Prove restore on replacement infrastructure while the original manager and database hosts are unavailable. Use an independent heartbeat to detect missed monitoring cycles and off-host backups.
- Track host, connection, replication, and job health. Offer optional Discord alerts, off by default and independent of monitoring and backup results. See [replica-set operations](docs/27-remote-management-replica-set-and-recovery.md) and [monitoring and alerts](docs/28-built-in-monitoring-and-discord-alerts.md).

## Delivery and scope limits

Build with Node.js 26 LTS, strict TypeScript, Commander, Zod, `ssh2`, the MongoDB Node.js driver, SQLite, Pino, and Vitest. Pin pnpm for development and CI and distribute a scoped npm package exposing `dbpilot`. Deliver inventory and SSH first, then standalone lifecycle, recovery and monitoring, and finally replica-set operations. Gate production use on real-VM qualification and application-level recovery drills; report measured recovery times rather than promising an RPO or RTO.

The release plan excludes a dashboard, web API, hosted control plane, resident agents on database hosts, cloud provisioning, sharding, and other databases. Point-in-time recovery, autoscaling, and external metrics dashboards are deferred. See the [roadmap](docs/21-roadmap-and-milestones.md) and [production priorities](docs/30-production-technology-priorities.md).
