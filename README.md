# dbpilot

`dbpilot` is a planned command-line tool for deploying, monitoring, and recovering self-hosted MongoDB Community on Ubuntu servers you already manage. It gives operators one terminal workflow for checking host compatibility, managing MongoDB, and restoring application data.

**Project status:** Design and requirements. The CLI is not implemented or available to install yet. The examples below show the proposed interface.

## What it will do

| Standalone release | Managed production phase |
| --- | --- |
| Register hosts with verified SSH keys and check compatibility before making changes. | Manage a three-member replica set from one Ubuntu management server. MongoDB handles elections, and applications connect directly to the replica set over private TLS. |
| Install MongoDB from signed APT packages, manage the systemd service, and roll back failed configuration changes. | Run scheduled backups and periodic health checks, with optional Discord alerts. |
| Manage databases and scoped users, inspect metrics and logs, and restore encrypted single-database backups to an isolated target. | Store encrypted backups off host and verify that they can be restored without the original manager or database hosts. |

## Proposed workflow

```sh
dbpilot init
dbpilot server add mongo-01 --host mongo-1.internal --user ubuntu --ssh-key ~/.ssh/id_ed25519
dbpilot mongodb compatibility mongo-01 --version 8.0 --output json
dbpilot mongodb install app-db --host mongo-01 --version 8.0
```

The compatibility check is read-only. `install` creates a plan for review; applying it requires the returned plan ID. See the [CLI specification](docs/05-cli-command-specification.md) for command groups, output formats, and exit codes.

## Platform targets

The first configuration to qualify is **Ubuntu 24.04 LTS + MongoDB Community 8.0 on `amd64`**. The broader target is Ubuntu 24.04 or 26.04 LTS with MongoDB Community 8.0 or 9.0 on `amd64` or `arm64`, subject to signed package availability and testing in Ubuntu VMs. The local CLI targets Linux and macOS. See the [installation policy](docs/10-mongodb-installation-and-management.md) for current limits.

## Documentation

- [Requirements](requirements.md) — release scope, platform targets, and acceptance criteria
- [Architecture](docs/04-system-architecture.md) — local state, SSH, and MongoDB connections
- [Backup and recovery](docs/14-backup-and-restore.md) — archive format, restore checks, and disaster recovery
- [Roadmap](docs/21-roadmap-and-milestones.md) — build order and production release gates
- [Full specification](docs/README.md) — all chapters and diagrams
