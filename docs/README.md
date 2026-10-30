# dbpilot specification

`dbpilot` manages self-hosted MongoDB Community from a terminal. **Develop against a standalone server first; deploy production HA as three voting, data-bearing members managed from one operator-controlled Ubuntu server.** MongoDB owns elections, and applications connect directly to the database. The management server runs scheduled backups, monitoring and optional Discord delivery. No web API, dashboard, hosted control plane, or resident management agent on database hosts.

See the [requirements summary](../requirements.md) for the release scope and acceptance gates.

## Read the specification

| Document | Canonical decisions |
|---|---|
| [Architecture and connectivity](28-remote-management-replica-set-and-recovery.md) | Full Mermaid architecture, permissions, topology, client URI and failover |
| [CLI and state](06-cli-command-specification.md) | Commands, security boundaries, operation journal and output |
| [Installation and lifecycle](11-mongodb-installation-and-management.md) | Compatibility, signed package policy, helper and recovery |
| [Backup and disaster recovery](15-backup-and-restore.md) | Consistency, off-host storage and restore guarantees |
| [Monitoring and Discord](29-built-in-monitoring-and-discord-alerts.md) | Connections, metrics, event catalog and enable/disable behavior |
| [Delivery plan](22-roadmap-and-milestones.md) | Tests, packaging, production gates and future autoscaling |
| [Evidence and decisions](25-source-register.md) | Dated official sources, package observations and design rationale |

## Full requirements index

| Product and CLI | Host and runtime | Production and delivery |
|---|---|---|
| [01 Product overview](01-product-overview.md) | [08 Server management](08-server-management.md) | [20 Testing strategy](20-testing-strategy.md) |
| | [09 SSH architecture](09-ssh-architecture.md) | [21 Packaging and distribution](21-packaging-and-distribution.md) |
| [03 Product scope and requirements](03-product-scope-and-requirements.md) | [10 Remote execution](10-remote-execution-engine.md) | [22 Roadmap and milestones](22-roadmap-and-milestones.md) |
| [04 Technology stack](04-technology-stack.md) | [11 Installation and lifecycle](11-mongodb-installation-and-management.md) | [23 Risks and mitigations](23-risks-and-mitigations.md) |
| [05 System architecture](05-system-architecture.md) | [12 MongoDB configuration](12-mongodb-configuration.md) | [24 Open questions and assumptions](24-open-questions-and-assumptions.md) |
| [06 CLI command specification](06-cli-command-specification.md) | [13 Database and user management](13-database-management.md) | [25 Source register](25-source-register.md) |
| [07 CLI user experience](07-cli-user-experience.md) | [14 Metrics and monitoring](14-metrics-and-monitoring.md) | [26 Architecture review](26-architecture-review.md) |
| [27 Standalone database connectivity](27-database-connectivity.md) | [15 Backup and disaster recovery](15-backup-and-restore.md) | [28 Remote management and replica sets](28-remote-management-replica-set-and-recovery.md) |
| [All Mermaid diagrams and source files](diagrams/README.md) | [16 Logs and diagnostics](16-logs-and-diagnostics.md) | [29 Built-in monitoring and Discord alerts](29-built-in-monitoring-and-discord-alerts.md) |
| | [17 Local configuration and storage](17-local-configuration-and-storage.md) | [30 Future autoscaling](30-future-autoscaling.md) |
| | [18 Security architecture](18-security-architecture.md) | [31 Production technology priorities](31-production-technology-priorities.md) |
| | [19 Reliability and performance](19-reliability-and-performance.md) | |

## Compatibility at a glance · 2026-12-08

| Native Ubuntu host | MongoDB Community 8.0 | MongoDB Community 9.0 |
|---|---|---|
| 24.04 Noble | Vendor support and APT packages observed | Vendor support and APT packages observed |
| 26.04 Resolute | Vendor support from **8.0.37**; **APT installation blocked**: neither architecture index lists server packages | Vendor support from **9.0.4**; APT packages observed |

Target `amd64` and `arm64` only. An observed package is not a qualified release. Begin with **Ubuntu 24.04 + MongoDB 8.0 on `amd64`** as the first qualification lane; add each other tuple only after signed APT and VM checks. No patch has been qualified by this documentation review.

**Stack:** Node.js 26 LTS, strict TypeScript, Commander, Zod, `ssh2`, MongoDB Node.js driver, local SQLite, Pino and Vitest. Pin pnpm for development/CI; publish the CLI through the npm registry. Keep Ansible, WireGuard, Prometheus/Grafana and PITR tooling optional or deferred until the criteria in the [delivery plan](22-roadmap-and-milestones.md) are met.

**Reading rule:** Chapters 01–27 explain the standalone foundation and shared requirements. Chapters 28–29 specify the production management server, replica-set topology and scheduled monitoring; chapters 30–31 document future additions and optional technology. The command, lifecycle, backup and rollout chapters define the cross-cutting contracts. The architecture review records findings and release gates, not a second design. The design describes planned behavior, not an implemented CLI or a live-tested deployment.
