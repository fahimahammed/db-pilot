# 2. Tech stack

Versions were checked on 2026-12-16. Lock exact versions in `pnpm-lock.yaml` and update them on purpose, never by accident.

## Control server

| Part | Choice | Version | Why | Rejected |
|---|---|---|---|---|
| Runtime | Node.js LTS | 26 | Supported until April 2029 | Bun and Deno: less proven with native SSH and SQLite modules |
| Language | TypeScript, strict | 7.0 | One language for API, worker, CLI and console | |
| Packages | pnpm workspaces | 12 | Strict, fast, blocks unknown install scripts | npm, yarn |
| State | SQLite with `better-sqlite3` | 13.2 | One file, nothing to run | PostgreSQL: not needed for one controller |
| Jobs | Own table in the same SQLite file | | A job and its state commit together | Redis or BullMQ: another service |
| SSH | `ssh2` | 1.17 | Checks the host key before login | Calling the `ssh` program: harder to control and test |
| API | Fastify | 5.12 | Fast, with schema validation | Express: less built in. NestJS: heavier |
| Validation | Zod | 4.6 | One schema for input and types | |
| MongoDB access | Official `mongodb` driver | 7.10 | Understands replica sets | Running `mongosh` for every check |
| Logging | Pino | 10.4 | Structured, with redaction | |
| Console | React, Vite, TanStack Query, Tailwind | 19.3, 8.4, 5.108, 4.3 | Mature and common | |
| HTTPS | Caddy | 2.x | Automatic certificates | Nginx: manual certificates |
| Email | Nodemailer | 10.6 | SMTP with TLS, from any provider | A provider's own API: one more account to depend on |
| Metrics and logs | Built in: checks every minute, logs read on demand | | No extra service to run | VictoriaMetrics with VictoriaLogs: more parts to run and protect. Decision D13 |
| CLI | Commander | 15.1 | Common and small | |
| Tests | Vitest, Playwright | 5.1, 1.66 | Fast unit tests and real browser tests. The test browser is kept in the project folder | |

## Database servers

| Part | Choice | Version | Why |
|---|---|---|---|
| System | Ubuntu LTS | 24.04 | Supported by the Percona packages |
| Database | Percona Server for MongoDB | 8.0 (8.0.40-17 available) | Physical backup and point-in-time recovery |
| Backup | Percona Backup for MongoDB | 2.17 (2.17.1 available) | The only tested backup path |
| Migration | Percona ClusterSync | 1.x | Live copy into Percona Server |
| Firewall | nftables | Ubuntu package | Built in. Uses default deny |
| Helper | Go static binary, standard library only | Go 1.27.5 | Fixed list of root operations |

## How it runs on the control VPS

| | While building | Signed release |
|---|---|---|
| dbpilot | From source with `pnpm` | systemd service `dbpilot`, from `/opt/dbpilot/current` with its own Node.js 26.13.0 |
| Console access | SSH tunnel from your PC | HTTPS through Caddy, from Ubuntu's package |
| Metrics | Checks every minute | The same |
| State file | `~/.dbpilot/dbpilot.db` | `/var/lib/dbpilot/dbpilot.db`, master key in `/etc/dbpilot/keys/` |
| Updates | `git pull` | `dbpilot-update` or the console. Checks the signature, copies the database, and goes back when the new version does not start |

Nothing runs in Docker: not dbpilot, and not MongoDB. Releases are signed with Ed25519 and come with a CycloneDX bill of materials (`sbom.json`).

## Checked so far

| Check | Result |
|---|---|
| `better-sqlite3`, `ssh2`, TypeScript 7 and Vitest together on Node.js 26 | Works on macOS arm64 |
| SQLite can enforce one active operation per cluster | Works, using a partial unique index |
| A wrong SSH host key is refused before any login attempt | Works |
| Percona packages for Ubuntu 24.04 | Found for `amd64` and `arm64` |
| Percona packages for Ubuntu 26.04 | Not found |
| The commands, files and answers of PBM 2.17.1 that dbpilot relies on | Read in its source code, not run |
| Backup to R2 and a restore to a chosen second | **Not tested yet.** This is Part A of the [testing guide](./05-human-testing-guide.md) |

## Rules for adding a dependency

1. Explain what it replaces and why the standard library is not enough.
2. Check its licence, last release date and open security reports.
3. Wrap it behind an interface if it talks to a network, disk or server.
4. Install scripts stay blocked unless listed in `pnpm-workspace.yaml`.
