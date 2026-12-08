
---
name: security-review
description: Review and harden dbctl's SSH access, remote command execution, credential handling, local configuration, and destructive operations.
---

# Security Review

## Project Threat Model

`dbctl` is a local CLI that connects to remote Ubuntu servers over SSH to administer MongoDB.

Assume:

- CLI arguments and configuration values may be malicious.
- Network connections can be intercepted or redirected.
- Remote hosts may be misconfigured or compromised.
- Logs and temporary files may be exposed.
- Commands can cause data loss or service interruption.

## SSH Security

- Verify SSH host keys.
- Never silently accept unknown or changed host keys.
- Provide an explicit first-connection trust flow.
- Persist trusted host fingerprints securely.
- Treat host-key changes as security events.
- Stop connections when a previously trusted host key changes.
- Prefer SSH keys or approved SSH agent flows over passwords.
- Use connection, authentication, and operation timeouts.
- Close SSH sessions and channels after success, failure, timeout, and cancellation.
- Never disable host-key verification to make connections succeed.

## Remote Command Execution

- Never concatenate untrusted input into shell commands.
- Prefer structured command execution with fixed executable paths and validated arguments.
- If a shell is unavoidable, use a reviewed quoting and escaping strategy.
- Reject control characters and unexpected values.
- Never use `eval`.
- Avoid constructing nested shell commands from user input.
- Avoid passing secrets in command-line arguments.
- Separate command, arguments, environment, working directory, and timeout.
- Capture stdout and stderr separately.
- Limit command output size.
- Use least privilege.
- Use `sudo` only for operations that require it.

## Credential Protection

- Store secrets only when necessary.
- Explain where credentials are stored.
- Restrict secret file permissions, typically `0600`.
- Restrict private configuration directories, typically `0700`.
- Never commit credentials, keys, tokens, or real server inventories.
- Redact secrets from logs, errors, debug output, and diagnostics.
- Avoid placing secrets in URLs, shell history, environment dumps, or temporary files.
- If temporary secret files are unavoidable, create them securely and guarantee cleanup.
- Do not claim secure deletion on SSDs or journaling filesystems.

## Local Application Security

- Validate persisted configuration when loading it.
- Treat local configuration as untrusted input.
- Protect against path traversal and malformed data.
- Use atomic writes where feasible.
- Apply restrictive file permissions.
- Avoid following unexpected symlinks when writing sensitive files.
- Do not leak credentials in backups or exported diagnostics.
- Keep dependencies minimal.
- Review security advisories for critical dependencies.

## Authorization and Destructive Actions

- Clearly identify the target server and operation before execution.
- Require explicit confirmation for destructive operations.
- Provide a deliberate `--yes` option for automation.
- Never interpret missing input as consent.
- Apply additional safeguards for:
  - Database deletion
  - Restore-overwrite
  - Data-directory changes
  - Replica-set reconfiguration
  - Major-version upgrades
- Prefer dry-run modes for complex operations.
- Make operations auditable without recording secrets.

## Logging and Error Handling

- Use structured logs.
- Include operation IDs and non-secret target identifiers.
- Redact passwords, private keys, tokens, and connection strings.
- Bound log and command output sizes.
- Avoid exposing sensitive internal paths in normal user-facing errors.
- Retain useful debugging context securely.
- Ensure diagnostics do not collect database contents or secret-bearing files.

## Security Review Checklist

For every new feature, ask:

1. What inputs are user-controlled?
2. Can input reach a shell, filesystem path, URL, or privileged command?
3. How is the SSH host authenticated?
4. What privilege does the remote operation require?
5. Can credentials appear in logs, process arguments, files, or errors?
6. What happens on timeout, cancellation, and partial failure?
7. Is the operation destructive or service-impacting?
8. Is confirmation or dry-run required?
9. Are temporary resources cleaned up?
10. Are adversarial tests included?

## Required Security Tests

- Reject unknown and changed SSH host keys.
- Test command argument validation.
- Test shell metacharacter payloads.
- Test path traversal and malformed configuration.
- Verify secrets are absent from logs and errors.
- Test restrictive file permissions where supported.
- Test cleanup after timeout and cancellation.
- Verify destructive operations cannot run without explicit authorization.
