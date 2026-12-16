---
name: go-node-helper
description: Use when adding or changing a root operation on database servers, editing the dbpilot Go helper, its sudoers rule, request format or allowed operations, or when code wants to run sudo or a shell script over SSH.
---

# The root helper

A small Go program on each database server. It is the **only** way dbpilot gets root. It runs once per request and exits.

## The boundary

```text
# /etc/sudoers.d/dbpilot
dbpilot ALL=(root) NOPASSWD: /usr/local/sbin/dbpilot-helper ""
```

The final `""` means **no arguments are allowed**. The controller always runs the same command, `sudo -n /usr/local/sbin/dbpilot-helper`. Everything else, including the operation name, goes in one JSON document on stdin:

```json
{ "protocol": 1, "operationId": "0192...", "op": "firewall.apply", "args": { "allow": ["10.0.0.5/32"] } }
```

It returns one JSON document on stdout. Messages for people go to stderr.

The helper, its folder and its policy file belong to root. The `dbpilot` user cannot write to any of them.

## It refuses

- Any command-line argument, unknown `op`, unknown field, wrong protocol or more than 1 MiB of input
- Any **path, URL, unit name, package name or command** from the caller. These are constants in the helper
- A package version that is not in its root-owned policy
- A second operation while one is running (file lock)
- A request whose preconditions fail, such as formatting a disk that is not empty

Checks in the controller do not count here. The helper assumes that the caller may be hacked.

## Writing an operation

1. Add it to the fixed table with its own args struct. Decode with `DisallowUnknownFields`.
2. Run programs with `exec.Command` and separate arguments. Never `sh -c`.
3. Write files as: temporary file in the same root-owned folder, permissions, `fsync`, rename.
4. Save one receipt for each `op`, with the `operationId` and the SHA-256 of the args, so `check()` in `operation-engine` can read the result after a lost connection.
5. The same `operationId` with different content is an error.

Never add `run_script`, `exec`, `write_file` or similar general operations, not even for debugging or "temporarily".

## Tests

Fuzz the decoder. Test extra arguments, unknown fields, path tricks, symlinks, two calls at once, and being killed between each write.
