# Phase 4 Production Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person installs dbpilot with one command, hears about every problem by email, learns from an outside service when dbpilot itself stops, gets tested MongoDB patches without an outage, and updates dbpilot with a way back.

**Architecture:** Alerts are computed from what the monitor already measures, every minute, and kept as open or closed problems in SQLite, so one email can say what is new and what is solved. Logs are read on demand through the helper. A patch update is an operation like the others: secondaries first, one at a time, then the primary after it handed over. A release is a signed manifest with the checksum of every file. The installer and the updater refuse anything that does not match the public key installed with the first version.

**Tech Stack:** Node 26 with systemd on Ubuntu 24.04, Caddy from Ubuntu's own packages for HTTPS, Ed25519 signatures (`node:crypto`, `openssl pkeyutl` in the installer), SMTP with `nodemailer`, `journalctl` and the MongoDB log file on the servers, GitHub Actions.

**Spec:** [`dbpilot.md`](../../dbpilot.md): FR-01, FR-41, FR-42, FR-43, FR-70, FR-72, SEC-9, section 5.6, NFR-5, NFR-6. SEC-10 (outside security review), load tests and the 30-day trial are done by people.

## Decisions

| Topic | Choice | Why | Rejected |
|---|---|---|---|
| Packaging (chosen by the owner, 2026-12-17) | Native: a systemd service, each version with its own Node in `/opt/dbpilot/releases/<version>/node`, each version in `/opt/dbpilot/releases/<version>`, `current` is a link | No Docker anywhere. A rollback switches a link | Docker Compose, as dbpilot.md said before |
| Logs (chosen by the owner) | Read on demand: the helper reads the end of the MongoDB log or the journal of `pbm-agent`. Operation events are kept in SQLite | Nothing new runs on the servers | VictoriaLogs and Vector |
| Email (chosen by the owner) | SMTP with `nodemailer`, password sealed like other secrets | Works with every provider | One provider's HTTP API |
| Which problems are alerts | Server away, no primary, reduced or stopped, new primary, delay over 30 s, disk over 80%, failed operation, backup problem or gap, certificate within 14 days of its end, update skipped | FR-42's list, plus what an operator must act on | Every metric |
| Flapping | A problem must be seen in 2 rounds in a row. "No primary" counts at once | An election takes seconds. Writes stopping is always news | Alert on the first look |
| Grouping | One email per round with every new and every solved problem. A problem is reminded after 24 hours | Five servers failing must not send five emails | One email per problem |
| Email that cannot be sent | Stays unsent and is tried again in the next round. The console shows the error | A mail server outage must not lose an alert | Dropping it |
| Heartbeat | dbpilot calls a URL every minute while its monitor works. HTTPS only, never a private address | The outside service alerts when the calls stop: FR-43 | dbpilot checking itself |
| Which MongoDB versions | Only versions on the tested list in the release, only newer, same major version | FR-70 | Whatever apt offers |
| How a server is updated | Install the new packages while MongoDB runs, then restart it. Only the restart stops it | Shortest pause per server | Stop first, then install |
| Proof that a server is updated | The version that the running MongoDB reports | A package can be newer than the program that runs | The package version only |
| Maintenance window | Each database has a weekday and hour in UTC, on or off, and "not before" a date. One server updates only if an owner allowed the downtime | FR-70: "can be deferred, single nodes warn" | One global window |
| Before an automatic update | Healthy, every delay known and low, a backup in the last 26 hours when backups are on, nothing else unfinished. Otherwise skip and alert | Section 5.6 | Updating anyway |
| Release signature | Ed25519 over `manifest.json`, which has the SHA-256 of every file and of the Node tarball | One signature covers everything. `openssl` on Ubuntu 24.04 can check it | GPG |
| Signing key | Made by `node scripts/signing-key.ts` outside the repository. CI reads it from a secret. Only the public key is committed | A key in the repository is a key for everyone | A key made by dbpilot's CI |
| Who updates | A root service `dbpilot-update`, started by `sudo dbpilot-update` or by a request file that the console writes (systemd path unit) | Only root can restart the service. The console never gets root | sudo rights for the service user |
| Before the switch | Stop dbpilot, copy the SQLite file, switch the link, start, wait for `/api/health` with the new version for 90 s. Otherwise put the copy and the old link back | A new version can change the database. Its old code must get the old database back | Only switching the link |
| Kept versions | The current one and two older ones | Room for a rollback by hand | All of them |
| SBOM | CycloneDX JSON from the lock file and `go.mod`, inside every release | SEC-9 without a new tool | An extra scanner |

## Global Constraints

- One active operation per database. `check` only reads. A lost connection means unknown.
- A rolling update never makes a change that could leave no majority, and stops at the first server that is not healthy. The others stay on the old version.
- Texts never promise "zero downtime". With one server, the update says that the database is away for some seconds.
- Secrets (SMTP password, heartbeat URL, signing key) never appear in logs, errors, the audit log or answers.
- Server output (logs) is untrusted: plain text, limited length, no control characters.
- Only `nodemailer` is a new npm package. Nothing is installed globally.

## Review Focus

1. The mail server is down for an hour: alerts are kept and sent later, and a solved problem is still reported as solved. *(Task 5)*
2. A secondary does not come back after its update: the update stops, the primary is never restarted, and an alert says so. *(Task 3, 4)*
3. A release with a valid signature but a changed file, or an older version, is refused. *(Task 9, 11)*
4. The new dbpilot version starts but changed the database and fails its health check: the old version runs again with the old database. *(Task 11)*
5. The heartbeat URL points to a private address or to the controller itself: refused. *(Task 6)*

## Tasks

### Task 1: Store

**Files:** `packages/store/src/{migrations,alert-store,settings-store}.ts`. **Produces:** migration 6 with `alert_settings`, `alerts`, `maintenance`, `operation_events`; `AlertStore.{settings, save, open, sync, unsent, markSent}`; `ClusterStore.{maintenance, setMaintenance}`; operation events.

- [x] A problem is opened once and closed once; an unsent email stays in the list
- [x] Settings with sealed secrets round-trip

### Task 2: Helper

**Files:** `helper/{install,logs}.go`. `mongodb.install` with a newer tested version upgrades held packages and marks a restart. New `logs.read {service, minutes, contains, lines}`.

- [x] Older or other-major versions are refused; the running MongoDB is not stopped by the install
- [x] Logs: only known services, at most 2000 lines, plain text, filter is a plain string

### Task 3: Rolling update operation

**Files:** `packages/cluster/src/{member-steps,operations,worker,create}.ts`. **Produces:** operation `update` (param `version`), `planUpdate`.

- [x] Secondaries first, one at a time, primary last after it handed over; lost connection at every command
- [x] Stops at an unhealthy server, and the others stay on the old version

### Task 4: Maintenance window

**Files:** `packages/cluster/src/maintenance.ts`, monitor. **Produces:** `dueUpdate(cluster, settings, now)`, automatic `update` in the window.

- [x] Runs once in its hour; skips and alerts when not healthy, without backup, or with one server without permission

### Task 5: Alerts and email

**Files:** `packages/cluster/src/{alerts,mail}.ts`, monitor. **Produces:** `problemsOf(...)`, `Alerter.round()`, `sendTest()`.

- [x] Two rounds before an alert, no primary at once, one email with new and solved, retry after a mail error, reminder after 24 h

### Task 6: Heartbeat

**Files:** `packages/cluster/src/heartbeat.ts`. Every minute while the monitor finished a round in the last 2 minutes.

- [x] HTTPS only, private and controller addresses refused, the URL is never logged

### Task 7: API

**Files:** `apps/api/src/routes/upkeep.ts`, clusters routes. Routes: alert settings and tests (owner), alert list, logs (operator), maintenance and `POST …/update` (operator; one server needs `acceptDowntime`), controller version and update request (owner).

- [x] Every route in `apps/api/src/__tests__/access.test.ts`; secrets are never returned

### Task 8: Console

Alerts page (email, heartbeat, tests, open problems), Logs page, maintenance and update on the database page, Controller update on the admin page. Browser tests with axe.

### Task 9: Release

**Files:** `scripts/{release,signing-key}.ts`, `packages/core/src/release.ts`, `release-key.pem`. **Produces:** `dist/release/<version>/` with tarball, `manifest.json`, `manifest.sig`, `sbom.json`, `install.sh`.

- [x] Verification refuses a changed file, a changed manifest, another key

### Task 10: Installer

**Files:** `scripts/install.sh`. Tested with stub commands under a fake root.

- [x] Verifies before it installs, refuses another Ubuntu, never overwrites an existing data folder, prints the setup code

### Task 11: Self-update

**Files:** `apps/cli/src/updater.ts`, systemd units in `scripts/systemd/`.

- [x] Signature, checksum and "newer" are checked; a failed health check puts the old version and the old database back

### Task 12: CI

`.github/workflows/{ci,release}.yml`: frozen lock file, typecheck, tests, browser tests, `pnpm audit`, `go vet`; releases built on Ubuntu 24.04 and signed with a secret.

### Task 13: Documentation

dbpilot.md decisions and tech stack, 02, 04 (install), 05 (B4), 06 (no longer *target* where built), 07, README.

## What only a real server can prove

Caddy getting a certificate, the installer on a fresh Ubuntu 24.04, apt upgrading PSMDB while it runs, a real SMTP provider, the outside heartbeat service, systemd restarts and rollback, GitHub's release upload. Tests 4.1 to 4.6 of the [testing guide](../05-human-testing-guide.md), the security review (SEC-10) and the 30-day trial are for people.

## Changed while building

| What | Planned | Built | Why |
|---|---|---|---|
| Node.js | One `/opt/dbpilot/node` | Inside each release, `releases/<version>/node` | A rollback switches dbpilot and its Node in one step |
| The first primary | Every new primary is an event | Only a change from a known primary is emailed | The first election of a new database is its start, not a failover |
| Updater files | In `/var/lib/dbpilot/update` | Request there; result and database copies in root-owned `/var/lib/dbpilot-update` | The `dbpilot` user cannot plant a link that root then writes through |
| Which version | The controller looks for new releases | The owner enters a version; the updater checks that it is signed and newer | No release feed to trust or poll |
| An existing Caddyfile | Kept beside the new one | Ubuntu's default is kept beside it; one with other sites stops the installer | Moving it would take those sites offline |
| Server logs | Operators | Operators and owners. Viewers see alerts and the operation history | Server logs can hold client addresses and query text |
| Downtime in a window | Owner only | Only an owner can turn it on; an operator can then change the hour | It is a business decision, the hour is not |
| `/api/health` | `{ ok }` | `{ ok, version }` | The updater waits for the new version, not only for an answer |
| Signing key | Made during the build | Not made. Run `node scripts/signing-key.ts <outside the repository>` once and commit `release-key.pem` | The private key must be made and kept by its owner |
| CI actions | Pinned | Pinned by version tag, not by commit | Commit hashes could not be checked here. Pin them before the first release |

**Known limit.** A MongoDB patch that needs a newer helper installs that helper with `install-helper`, which needs full sudo on a server whose helper is older. Until a signed helper can replace itself, give the server full sudo for that update or install the helper by hand.

