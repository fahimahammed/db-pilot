# Phase 2 Backup and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The console shows which seconds can really be restored, and a restore to a new server works even when the old servers and the old controller are gone.

**Architecture:** Percona Backup for MongoDB (PBM) runs on the database server and writes to one bucket for each database. The controller reads that bucket itself, so the window never depends on a server that may be dead. Retention and bucket locks are done by the controller, with a permission that no server has. The controller saves its own encrypted snapshot to another bucket.

**Tech Stack:** PBM 2.17.1 (`percona-backup-mongodb` 2.17.1-1.noble), physical backups, S3 API with our own small SigV4 client, Cloudflare's R2 bucket lock API, better-sqlite3 online backup, AES-256-GCM.

**Spec:** [`dbpilot.md`](../../dbpilot.md): FR-05, FR-18, FR-30 to FR-35, SEC-5, SEC-7, NFR-3, D8.

## Decisions

| Topic | Choice | Why | Rejected |
|---|---|---|---|
| Buckets | One bucket and one key for each database, another for the controller | An R2 key can be limited to a bucket, not to a folder. This is the only way to keep keys separate (SEC-7) | One bucket with folders |
| Who computes the window | Controller, from file names and `*.pbm.json` in the bucket | Works when every server is gone | Asking `pbm status` on the server |
| Who deletes old backups | Controller | PBM's own cleanup would also remove backups that must be kept | `pbm cleanup` |
| Delete protection on R2 | Bucket lock rules for backups and oplog, age = retention + 1 day | PBM rewrites `.pbm.init` and `.pbm.restore/`, so those stay free | Locking the whole bucket |
| Delete protection on S3 | The owner turns on Object Lock. dbpilot checks it and shows the answer | Needs a permission that the backup key must not have | dbpilot changes bucket settings |
| Running a backup | The helper waits until `pbm backup --wait` ends | The existing "busy means ask again" rule covers lost connections and restarts | A second way to follow work |
| Restore target | Always a new database on an unused server | D8. The only copy is never overwritten | Restore in place |
| Accounts after a restore | The restored data has the source's passwords. dbpilot logs in with those once, then gives the new database its own | Two databases must not share an admin password | Keeping the source's passwords |
| After a restore | The target forgets the source's bucket and has no backups until it gets its own | Two databases writing oplog to one place would destroy the source's window | Continuing in the same bucket |
| Proof of the restored second | dbpilot writes a clock document every minute and reads it after a restore | A drill then proves the time, not only that files arrived | Counting documents only |
| Controller snapshot | SQLite online backup, encrypted with the data key. The file also holds that key, locked by the recovery key | The recovery key alone is enough on a new computer | A second passphrase |

## Global Constraints

- Nothing is installed globally. No new npm package.
- Storage addresses use HTTPS and cannot point to the controller itself or to link-local addresses.
- Secrets travel on stdin only. They are never in arguments, logs, errors, answers or audit records.
- `pitr.oplogSpanMin` is 1. Default retention is 7 days. The daily backup time is in UTC.
- "Uploaded" is never called "recoverable". The console shows when a restore was last proven.
- During a physical restore nothing starts `mongod` and no PBM command runs, except `describe-restore` with a config file.

## Review Focus

1. The daily backup falls due while another operation runs: it starts as soon as that one ends, and not twice. *(Task 5)*
2. The bucket answers with an error or not at all: the old window stays visible with the time of the last look, never an empty one that looks real. *(Task 5)*
3. The chosen second lies in a gap, or becomes invalid between choosing and starting: refused before anything is changed. *(Task 6)*
4. A server of Phase 1 has an older helper and no full sudo: the operation says exactly what to do, and continues after that. *(Task 4)*
5. A backup must be kept, and retention runs: it stays, also when a lower retention is set. *(Task 2, 5)*

## Tasks

### Task 1: S3 client

**Files:** `packages/backup/src/s3.ts`. **Produces:** `class S3Bucket { put, get, list(prefix, { after, delimiter }), delete, objectLock }`, `testAccess(bucket, prefix)`.

- [x] Signature checked against the example in Amazon's documentation; listing over several pages; errors name the code of the storage, never the key

### Task 2: Window, retention and locks

**Files:** `packages/backup/src/{window,archive,locks}.ts`. **Produces:** `restorable(backups, chunks): { ranges, gaps }`, `expired(...)`, `Archive.refresh()`, `lockRules(...)`, `R2Locks.apply(...)`.

- [x] A range starts one second after the last write of the first base backup in an unbroken row of oplog files, and ends with that row
- [x] The newest base backup before the window is never deleted, nor one that is kept

### Task 3: Store

- [x] Migration 4: `backup_settings`, `backups`, `restores`; `BackupStore`; `KeyRing.sealSnapshot` and `openSnapshot`

### Task 4: Go helper

| Operation | Args |
|---|---|
| `backup.install` | `version` |
| `backup.connect` | `password`, `archive`, `storage: { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey }` |
| `backup.run` | none. The receipt holds the name of the backup |
| `backup.restore` | `from`, `to` (replica set names), `time` or `backup` |

- [x] Order of a restore exactly as in the `backup-recovery` skill; `Restart` of both services checked first

### Task 5: Operations and regular work

- [x] `backup-setup`, `backup-settings`, `backup`; `delete` with a last backup
- [x] Daily backup, backup after a gap, window every minute, retention every hour

### Task 6: Restore and drill

- [x] `restore`: build the new database, restore, own passwords, forget the source's bucket, check the data, record the time
- [x] Connection lost at every step, as for `create`

### Task 7: Controller backup and recovery

- [x] Every hour and after each operation; `pnpm dbpilot controller restore` on an empty computer

### Task 8: API, console, documents

- [x] Routes with their roles, Backups pages, browser tests with axe, guides and runbook

## Changed while building

| Change | Why |
|---|---|
| No `backup.disconnect` | `backup.restore` and `mongodb.retire` remove the keys themselves, so no moment exists in which they can be forgotten |
| `backup.restore` takes no password | The account is already on the server from `backup.connect` |
| `backup-setup` also works for new keys | One way to change the storage |
| The storage for the controller can only be set in the console by an owner, not with an API token | Whoever sets it gets a copy of every secret, locked by the recovery key |
| Backups of deleted databases are never deleted | Nobody looks after them, and a wrong guess cannot be undone |

## What only a real server can prove

PBM, MongoDB, R2 and systemd are simulated in the automatic tests. [Part A and Phase 2 of the testing guide](../05-human-testing-guide.md) prove: PBM with R2 over the S3 type, the lock refusing a delete, PBM's exit code after a restore, the marker test, and the real recovery time.
