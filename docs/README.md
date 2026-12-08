# dbpilot specification

`dbpilot` manages self-hosted MongoDB Community from a terminal. **Develop against a standalone server first; deploy production HA as three voting, data-bearing members managed from one operator-controlled Ubuntu server.** MongoDB owns elections, and applications connect directly to the database. The management server runs scheduled backups, monitoring and optional Discord delivery. No web API, dashboard, hosted control plane, or resident management agent on database hosts.

See the [requirements summary](../requirements.md) for the release scope and acceptance gates.

## Read the specification

| Document | Canonical decisions |
|---|---|
| [Architecture and connectivity](27-remote-management-replica-set-and-recovery.md) | Full Mermaid architecture, permissions, topology, client URI and failover |
| [CLI and state](05-cli-command-specification.md) | Commands, security boundaries, operation journal and output |
| [Installation and lifecycle](10-mongodb-installation-and-management.md) | Compatibility, signed package policy, helper and recovery |
| [Backup and disaster recovery](14-backup-and-restore.md) | Consistency, off-host storage and restore guarantees |
| [Monitoring and Discord](28-built-in-monitoring-and-discord-alerts.md) | Connections, metrics, event catalog and enable/disable behavior |
| [Delivery plan](21-roadmap-and-milestones.md) | Tests, packaging, production gates and future autoscaling |
| [Evidence and decisions](24-source-register.md) | Dated official sources, package observations and design rationale |

## Full requirements index

| Product and CLI | Host and runtime | Production and delivery |
|---|---|---|
| [01 Product overview](01-product-overview.md) | [07 Server management](07-server-management.md) | [19 Testing strategy](19-testing-strategy.md) |
| [02 Product scope and requirements](02-product-scope-and-requirements.md) | [08 SSH architecture](08-ssh-architecture.md) | [20 Packaging and distribution](20-packaging-and-distribution.md) |
| [03 Technology stack](03-technology-stack.md) | [09 Remote execution](09-remote-execution-engine.md) | [21 Roadmap and milestones](21-roadmap-and-milestones.md) |
| [04 System architecture](04-system-architecture.md) | [10 Installation and lifecycle](10-mongodb-installation-and-management.md) | [22 Risks and mitigations](22-risks-and-mitigations.md) |
| [05 CLI command specification](05-cli-command-specification.md) | [11 MongoDB configuration](11-mongodb-configuration.md) | [23 Open questions and assumptions](23-open-questions-and-assumptions.md) |
| [06 CLI user experience](06-cli-user-experience.md) | [12 Database and user management](12-database-management.md) | [24 Source register](24-source-register.md) |
| [26 Standalone database connectivity](26-database-connectivity.md) | [13 Metrics and monitoring](13-metrics-and-monitoring.md) | [25 Architecture review](25-architecture-review.md) |
| [All Mermaid diagrams and source files](diagrams/README.md) | [14 Backup and disaster recovery](14-backup-and-restore.md) | [27 Remote management and replica sets](27-remote-management-replica-set-and-recovery.md) |
| | [15 Logs and diagnostics](15-logs-and-diagnostics.md) | [28 Built-in monitoring and Discord alerts](28-built-in-monitoring-and-discord-alerts.md) |
| | [16 Local configuration and storage](16-local-configuration-and-storage.md) | [29 Future autoscaling](29-future-autoscaling.md) |
| | [17 Security architecture](17-security-architecture.md) | [30 Production technology priorities](30-production-technology-priorities.md) |
| | [18 Reliability and performance](18-reliability-and-performance.md) | |

## Compatibility at a glance · 2026-12-08

| Native Ubuntu host | MongoDB Community 8.0 | MongoDB Community 9.0 |
|---|---|---|
| 24.04 Noble | Vendor support and APT packages observed | Vendor support and APT packages observed |
| 26.04 Resolute | Vendor support from **8.0.37**; **APT installation blocked**: neither architecture index lists server packages | Vendor support from **9.0.4**; APT packages observed |

Target `amd64` and `arm64` only. An observed package is not a qualified release. Begin with **Ubuntu 24.04 + MongoDB 8.0 on `amd64`** as the first qualification lane; add each other tuple only after signed APT and VM checks. No patch has been qualified by this documentation review.

**Stack:** Node.js 26 LTS, strict TypeScript, Commander, Zod, `ssh2`, MongoDB Node.js driver, local SQLite, Pino and Vitest. Pin pnpm for development/CI; publish the CLI through the npm registry. Keep Ansible, WireGuard, Prometheus/Grafana and PITR tooling optional or deferred until the criteria in the [delivery plan](21-roadmap-and-milestones.md) are met.

**Reading rule:** Chapters 01–26 explain the standalone foundation and shared requirements. Chapters 27–28 specify the production management server, replica-set topology and scheduled monitoring; chapters 29–30 document future additions and optional technology. The command, lifecycle, backup and rollout chapters define the cross-cutting contracts. The architecture review records findings and release gates, not a second design. The design describes planned behavior, not an implemented CLI or a live-tested deployment.
