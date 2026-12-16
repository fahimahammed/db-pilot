---
name: security-review
description: Use when reviewing dbpilot changes, or before merging code that touches SSH, sudo, the node helper, secrets, login, roles, tokens, firewall, TLS, storage credentials, user input or destructive actions.
---

# Security review for dbpilot

The controller can reach every database server, so treat any controller bug as a bug on all of them. Report what you can show, with file and line.

## Check each change

| Area | Must be true |
|---|---|
| SSH | Host key is compared **before** login. Changed key stops the connection. No option turns this off |
| Commands | Fixed commands only. User input travels as JSON on stdin, never in a command string |
| Root | Only through the helper. See `go-node-helper` |
| Secrets | Not in arguments, environment dumps, logs, errors, audit, URLs or test fixtures. `redact()` runs before an error is stored |
| MongoDB | Driver with command objects. No `mongosh --eval` with built strings |
| Roles | Checked on the server for each route and each project |
| Server output | Untrusted: size limit, schema check, escaped in the console |
| Outgoing URLs | S3 endpoints and webhooks entered by users cannot reach `localhost`, `169.254.169.254` or the controller itself |
| Storage | Database servers cannot change retention or delete locked backups |
| Destructive actions | Typed confirmation checked on the server, not only in the console |
| SQL | Bound parameters. Each `UPDATE` and `DELETE` has the right `WHERE` |
| Dependencies | Lockfile changed on purpose. No new install script without a reason |

## Ask

1. What if the database server is hostile and lies in its output?
2. What if this runs twice, or stops halfway?
3. What can a Viewer token do with this?
4. If this secret leaks, what does it open, and how is it replaced?

## Report format

| Severity | Where | What can happen | Fix | Test to add |
|---|---|---|---|---|

Critical or high findings block the merge. Say what you did **not** check.

Never "fix" a failure by turning off host key checks, login, TLS verification or the firewall.
