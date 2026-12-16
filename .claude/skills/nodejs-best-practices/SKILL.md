---
name: nodejs-best-practices
description: Use when writing Node.js runtime code in dbpilot such as the worker, startup and shutdown, the controller lease, a second controller started by accident, database migrations, SQLite access or backup, timeouts, SSH sessions or parallel work across servers, or when seeing SQLITE_BUSY, hanging processes or leaked connections.
---

# Node.js runtime in dbpilot

One controller process owns all work. It must be safe to kill at any moment.

## Startup order

1. Open SQLite. If migrations are waiting **and** another controller holds a live lease, exit 1 without migrating. Otherwise migrate.
2. Take the controller lease. If another process holds it, print who and **exit 1 before touching any operation**.
3. Call `markInterrupted()`, which turns leftover `running` operations into `unknown`.
4. Start the worker, then the API.

Migrating under a running controller can break it. Step 3 before step 2 would break the operations of a controller that is still alive.

Renew the lease on a timer. If renewal fails, stop starting new steps and exit.

## SQLite

- `better-sqlite3` is synchronous. Keep transactions short, and never `await` inside one.
- Never hold a transaction open during SSH, HTTP or MongoDB calls: save intent, do the work, save the result.
- Set WAL, `foreign_keys = ON` and `busy_timeout = 5000` on every connection.
- Back up with `db.backup()`. Never copy the live file.

## Remote work

- Every SSH, HTTP and MongoDB call has a timeout.
- A timeout means **unknown**, not failed. **REQUIRED:** use `operation-engine` for steps that change a server.
- Retry reads only. Never wrap a changing call in a generic retry helper.
- Limit parallel servers (default 4). Use `Promise.allSettled` when every server must be reported.
- Close sessions in `finally`. Limit captured output to 1 MiB.

## Shutdown

On `SIGTERM`: take no new steps, let the current step finish for up to 30 s, close sessions, release the lease, exit. A step cut off here becomes `unknown` at the next start, which is expected.
