
---
name: mongodb-dba
description: Install, configure, operate, monitor, back up, and restore MongoDB 8.0 and 9.0 on supported Ubuntu servers managed by dbctl.
---

# MongoDB DBA

## Supported Scope

- Support MongoDB 8.0 and 9.0 only.
- Do not silently install another major version.
- Target Ubuntu 24.04 and 26.04 only after verifying official MongoDB compatibility.
- Use official MongoDB documentation as the source of truth for package names, repositories, supported platforms, and configuration options.

## Preflight Checks

Before installation or modification:

1. Detect Ubuntu release and architecture.
2. Verify the selected MongoDB version is supported on that OS.
3. Check CPU, memory, disk capacity, filesystem, and available ports.
4. Check existing MongoDB packages, processes, data directories, and configuration.
5. Detect whether the host belongs to a replica set or sharded deployment.
6. Stop and report conflicts rather than overwriting an existing installation.

## Installation and Upgrades

- Configure the official MongoDB repository using its current documented method.
- Verify the repository signing key.
- Explicitly select the requested MongoDB version.
- Never rely on an unqualified latest package.
- Verify package origin and installed server version.
- Prevent accidental major-version upgrades.
- Verify supported upgrade paths before upgrading.
- Take and verify a backup before risky upgrades.
- Never downgrade database files in place.
- Do not restart MongoDB until the operational impact is understood.

## MongoDB Configuration

- Treat `/etc/mongod.conf` as structured YAML.
- Do not use fragile text substitutions.
- Preserve unrelated settings when modifying configuration.
- Validate YAML before restarting MongoDB.
- Apply least-privilege ownership and permissions to data, log, and key files.
- Configure bind addresses deliberately.
- Never expose MongoDB publicly by default.
- Enable authentication.
- Use strong, unique credentials.
- Configure TLS when required.
- Keep replica-set and sharding settings explicit.
- Redact secrets when displaying effective configuration.

## Service Lifecycle and Health

- Discover the actual systemd service unit, commonly `mongod`.
- Distinguish service state from database readiness.
- Verify database connectivity after startup.
- Use appropriate MongoDB health commands, such as `ping` and server status.
- Inspect journal and MongoDB logs when startup fails.
- Do not report a node as healthy solely because its systemd service is active.

## Database and User Management

- Require explicit database, username, and role inputs.
- Follow least-privilege authorization.
- Avoid broad administrative roles by default.
- Never display existing password material.
- Avoid logging credentials.
- Avoid embedding secrets in process arguments when safer alternatives exist.
- Make user creation and role changes explicit.
- Confirm destructive database, collection, and user removal operations.

## Monitoring

Collect MongoDB metrics and Linux metrics separately.

Where available, report:

- Connections
- Operations
- Memory usage
- Locks and queues
- Replication state
- Replication lag
- Storage-engine metrics
- Database and collection statistics

Metric requirements:

- Include units and collection timestamps.
- Distinguish counters from gauges.
- Calculate rates from timestamped samples.
- Never label cumulative counters as per-second rates.
- Treat unavailable metrics as unavailable, not zero.
- Avoid high-frequency polling that creates unnecessary load.
- Support live watch mode with bounded refresh intervals and clean cancellation.

## Backup and Restore

- Select backup methods based on deployment topology and consistency requirements.
- Use MongoDB Database Tools for logical backups where appropriate.
- Document consistency limitations for standalone and replica-set deployments.
- Follow MongoDB documentation for filesystem and snapshot backup consistency.
- Never casually copy a live data directory.
- Protect backup files with restrictive permissions.
- Verify backup completion, exit status, size, and metadata.
- Identify the restore target explicitly.
- Require confirmation before overwriting existing data.
- Never automatically delete the only known-good backup.
- Document retention and cleanup behavior.

## High-Risk Operations

Treat these operations as high risk:

- Replica-set reconfiguration
- Resync
- Repair
- Restore
- Major-version upgrade
- Data-directory changes

Before execution, show:

- Target host
- Deployment role
- Expected impact
- Backup status
- Rollback considerations

Additional rules:

- Do not run `mongod --repair` as a routine fix.
- Do not disable authentication as a troubleshooting shortcut.
- Do not bind MongoDB to all interfaces as a troubleshooting shortcut.
- Preserve logs and diagnostic evidence during incidents.

## Testing and Documentation

- Test version parsing and compatibility decisions independently.
- Test configuration generation and validation without a live database.
- Use disposable MongoDB environments for integration tests.
- Test standalone and replica-set behavior separately.
- Document prerequisites, commands, expected output, failure modes, and rollback steps.
