# Phase 1 Single Node Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One action turns a fresh VPS into a secure one-member MongoDB replica set, and an application on an allowed IP address can connect to it.

**Architecture:** The controller writes an operation to SQLite. A worker in the same process runs its steps. Root work goes through a small Go helper on the database server. MongoDB work uses the official driver through an SSH tunnel, so the controller needs no open database port. Desired state is in SQLite, and every step checks the real server.

**Tech Stack:** Go 1.27 (standard library only), `mongodb` 7.10, Node's `crypto`, nftables, systemd, Cloudflare API.

**Spec:** [`dbpilot.md`](../../dbpilot.md): FR-12, FR-18, FR-20, FR-21, FR-23, FR-24, FR-25, FR-40, FR-63, SEC-3 to SEC-6, D3.

## Decisions

| Topic | Choice | Why | Rejected |
|---|---|---|---|
| Worker | Inside the controller process | One program, one lease | Separate worker service |
| Controller to MongoDB | Driver through SSH to `127.0.0.1:27017`, with TLS verified | No extra open port, and the first admin can only be created from localhost | Open 27017 to the controller |
| Percona packages | Exact versions, our own apt source, signing key built into the helper | Nothing to download and run as root | `percona-release` script |
| Telemetry | Percona's telemetry agent is masked and its install report turned off | Servers send nothing without the owner knowing | Percona's default |
| Certificates | Own small X.509 writer, ECDSA P-256, checked with Node and OpenSSL | No packages added to the machine that reaches every database | `@peculiar/x509`, `node-forge` |
| Firewall | Own nftables table `inet dbpilot`, replaced in one step | Rules of other tools stay untouched | `flush ruleset` |
| Removed clients | Their open connections stop too | "Removed" must mean removed | Accept all established traffic first |
| Addresses | IPv4 for MongoDB | One family to test first | IPv6 |
| Metrics | Latest values, read over SSH every minute, kept in memory | Pushing needs the HTTPS address from Phase 4. History comes with VictoriaMetrics then | Metrics in SQLite |
| Dump import | File placed in `imports` on the control VPS | No huge uploads through the console | Browser upload |
| Deleted cluster | MongoDB is stopped, its data stays on the server | Nothing is lost by a wrong click | Wiping the disk |

## Global Constraints

- Nothing is installed globally. Go is kept in `.tools/` with a pinned checksum.
- The helper takes no command-line arguments, paths, URLs, package names or commands from the caller.
- Firewall and `authorization: enabled` are active before MongoDB listens on a network address.
- Passwords and keys travel on stdin only. They never appear in arguments, logs, errors or audit records.
- Every step has a read-only `check()`. A busy helper means "ask again later", never "failed".
- A one-node cluster is always labelled "not highly available".

## Review Focus

1. The connection is lost while `apt-get` runs: the next check waits for it and does not start a second install. *(Task 1, 5)*
2. The controller's own address is missing from new firewall rules: undone after 60 seconds. *(Task 1, 5)*
3. The server reboots: firewall first, then MongoDB, and its address must exist by then. *(Task 1)*
4. A retry of an old failed operation after newer changes: refused. *(Task 5)*
5. A DNS name in an access rule stops resolving: the last good addresses stay. *(Task 7)*

## Tasks

### Task 1: Go helper

**Files:** `helper/*.go`, `scripts/build-helper.ts`. **Produces:** `helper/dist/dbpilot-helper-linux-{amd64,arm64}`.

Request: `{ "protocol": 1, "operationId": string, "op": string, "args": object }` on one line. Answer: `{ "protocol": 1, "ok": true, "result": … }` or `{ "protocol": 1, "ok": false, "error": string }`.

| Operation | Args |
|---|---|
| `status` | none. Read only |
| `system.prepare` | none |
| `mongodb.install` | `version` |
| `firewall.apply`, `firewall.confirm` | `ssh: { port, from[] }`, `clients[]` / none |
| `mongodb.configure` | `clusterId`, `replicaSet`, `address`, `hostname`, `ca`, `certificate`, `maxConnections` |
| `mongodb.retire` | none |
| `mongodb.import` | `uri`, `from`, `to`, `bytes`. The archive follows the request line |

- [ ] Tests first: decoder (arguments, unknown fields, size, protocol, fuzz), each operation on a temporary root with recorded commands, lock, receipts

### Task 2: SSH input and tunnel

- [ ] `RemoteSession.exec(command, { timeoutMs, stdin? })`, `RemoteSession.forward(port)`; tests with a real in-process SSH server

### Task 3: Certificates

- [ ] `createAuthority(clusterId)`, `issueMemberCertificate(...)`; tests with `X509Certificate`, OpenSSL and a real TLS connection

### Task 4: Cluster store

- [ ] Migration 3: `clusters`, `nodes`, `db_users`, `access_rules`, `dns_settings`, operation `params` and `secret_sealed`; `ClusterStore`

### Task 5: Operations and worker

- [ ] `create`, `access`, `user.save`, `user.delete`, `connections`, `certificate`, `firewall-test`, `dns`, `import`, `delete`
- [ ] Worker: one operation per cluster, resume after a restart, ask again after a lost connection
- [ ] Tests on a simulated server: full create, connection lost at every step, resume

### Task 6: API

- [ ] Routes for clusters, users, access, connections, certificate, DNS, imports, status, resume; role matrix; no secret in any later answer

### Task 7: Background work

- [ ] Metrics every minute, DNS names of clients every 5 minutes, certificate renewal 30 days early

### Task 8: Console and documents

- [ ] Databases pages, browser tests with axe, setup and testing guides
