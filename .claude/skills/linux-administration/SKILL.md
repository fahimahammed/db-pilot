
---
name: linux-administration
description: Administer supported Ubuntu servers using safe Linux commands, systemd, Bash, package management, and OS metrics for dbctl.
---

# Linux Administration

## Project Context

`dbctl` remotely manages Ubuntu servers through SSH.

Initial target operating systems:

- Ubuntu 24.04
- Ubuntu 26.04

Verify actual compatibility before performing operations. Do not assume every MongoDB version supports every Ubuntu release.

## Operating Principles

- Verify OS release, architecture, kernel, privileges, and required utilities before changing a server.
- Detect capabilities instead of assuming package versions, paths, or service names.
- Prefer supported Ubuntu packages and documented system interfaces.
- Make operations repeatable and idempotent wherever possible.
- Avoid changing unrelated host configuration.
- Preserve existing configuration when modifying files.

## Safe Remote Execution

- Execute commands with a known working directory and controlled environment.
- Prefer argument-based execution over interpolating user input into shell strings.
- Validate every value that must enter a remote command.
- Use `sudo` only when elevated privileges are required.
- Never assume the SSH user has passwordless sudo.
- Capture exit status, stdout, and stderr separately.
- Apply timeouts to remote operations.
- Ensure remote processes do not unexpectedly outlive the requested operation.

## Ubuntu and Package Management

- Identify the exact Ubuntu release from `/etc/os-release`.
- Check package availability before installation or upgrade.
- Use `apt-get` for non-interactive automation with explicit options.
- Do not perform broad system upgrades as a side effect of installing MongoDB.
- Refresh package indexes only when needed.
- Verify third-party repository sources and signing keys.
- Never use deprecated `apt-key` workflows.

## systemd Management

- Inspect service state using:
  - `systemctl is-active`
  - `systemctl is-enabled`
  - `systemctl status`
- Use `start`, `stop`, `restart`, `reload`, and `enable` only after validating the target service.
- Distinguish active state from enabled-at-boot state.
- Verify service state after every change.
- Inspect journal logs when a service fails.
- Avoid unnecessary service restarts.
- Prefer systemd drop-ins over overwriting package-owned unit files.
- Run `systemctl daemon-reload` after changing unit definitions or drop-ins.

## Linux Metrics

Collect metrics through standard Linux interfaces and CLI utilities.

### CPU

- Use interval-based sampling.
- Do not interpret a single cumulative CPU counter as utilization.
- Clearly distinguish CPU utilization from load average.

### Memory

- Prefer `/proc/meminfo`.
- Report total, available, used, and cache/buffer information separately.
- Do not treat available memory as identical to free memory.

### Disk

- Use filesystem-level capacity and usage.
- Identify mount point and device.
- Report total, used, and available capacity.

### Network

- Read interface counters from `/proc/net/dev` or equivalent interfaces.
- Report cumulative bytes and packets.
- Calculate rates using timestamped samples.
- Do not label cumulative counters as per-second rates.

### Load Average

- Report 1-minute, 5-minute, and 15-minute values.
- Never label load average as CPU percentage.

### Metrics Requirements

- Include units.
- Include collection timestamps.
- Handle missing permissions and unavailable interfaces.
- Do not report unavailable metrics as zero.
- Keep raw values separate from formatted display values.

## Bash Scripting

- Use `#!/usr/bin/env bash` when Bash is required.
- Use `set -Eeuo pipefail` when appropriate.
- Quote variable expansions.
- Use arrays for argument lists.
- Validate inputs.
- Check command availability.
- Use traps for temporary-file and process cleanup.
- Avoid `eval`.
- Avoid sourcing untrusted files.
- Prefer stable machine-readable interfaces over parsing human-oriented command output.
- Make scripts safe to run more than once.
- Send diagnostics to stderr.
- Preserve meaningful exit codes.

## Configuration Changes

- Back up files before modifying them when appropriate.
- Write changes to temporary files.
- Validate the result before replacing the original.
- Use atomic replacement where feasible.
- Preserve ownership and permissions.
- Avoid broad text substitutions that can modify unrelated configuration.
- Verify the affected service after applying changes.
- Provide a rollback path for risky operations.

## Validation Checklist

Before executing a remote operation:

1. Confirm target OS and architecture.
2. Confirm required commands and permissions.
3. Check available disk space.
4. Check existing service state.
5. Execute the operation.
6. Verify the resulting state.
7. Capture logs and exit status on failure.
8. Avoid destructive cleanup unless explicitly requested.
