# 14 · Backup, restore and disaster recovery

**First release: one application database per logical archive.** Use qualified MongoDB Database Tools, compressed archive streaming and `age` encryption. The portable artifact and its manifest are the recovery contract. Keep manual local archives for development; require independent off-host recovery storage for production. A replica set improves availability but also replicates accidental deletes and corrupting writes.

| Mode | Decision |
|---|---|
| Scoped logical dump | Use the selected app DB only. Exclude `admin`, `local`, `config`, users and roles; restore them through separate provisioned configuration. Default `live-best-effort`; for a consistent multi-collection dump the operator fences writes and DDL throughout and explicitly marks `--quiesced`. The flag does not stop writers. |
| Whole-replica-set logical backup | Follow-on capability only. Vendor `mongodump --oplog` requires a full dump and captures writes during the dump. Full-instance archives can include users and role definitions. `mongorestore --oplogReplay` is incompatible with namespace filtering/remapping; it needs a separate isolated restore and credential review. Do not reuse the app-DB command. |
| PITR and physical snapshots | Deferred. PITR needs a qualified base backup and continuous, gap-checked off-host oplog history with tested replay; a scheduled dump or its captured oplog is not continuous PITR. Physical snapshots need coordinated storage capture and compatible recovery tooling. Don't assume external tools support both MongoDB lines or Community edition. |

## Run and archive

In managed mode, run one scheduler per deployment on the management host, a `systemd` calendar timer with `Persistent=true` for catch-up and a non-overlapping one-shot job. Use the same [operation reservation](05-cli-command-specification.md#state-and-concurrency) as manual runs. Initialize/store ID before starting, observe child execution, and use hard time/resource bounds (initially 2 h subject to measured workload). Run Tools from the manager over verified private TLS for HA. In standalone use a qualified local Tools client over a scoped SSH tunnel or a qualified unprivileged remote Tools wrapper where necessary; never copy the decryption key to the host. Use per-DB backup/restore identities and Tools `--config` in an exclusive protected runtime directory (prefer tmpfs), never passwords in argv or logs. Clean staging after confirmed process exit.

Write gzip archive → encrypt → hash with backpressure and adequate scratch/quota. Local output uses exclusive staging and atomic directory publish; object storage uses a unique run key, bounded multipart upload if applicable and a manifest published **last** after ciphertext and integrity checks. Cancel only when child/stream termination is verified; an unacknowledged stop or commit is unknown, not canceled or failed. Offline reconciliation can discover committed artifacts from manifests. Archive statuses distinguish committed/integrity checked, restore verified and application validated.

**Manifest:** format, archive and deployment IDs, source namespace, patch/FCV and Tools version, timestamps and consistency label, ciphertext length/SHA-256, storage locator/version, public recipient identifier and verification status in the catalog. On import verify digest from an independently trusted manifest/catalog or verified signing chain. Public-key encryption alone doesn't prove who made an archive. Use [S3 Object Lock or equivalent](24-source-register.md#official-references) only after verifying retention on actual object versions and testing the writer cannot delete or shorten protected retention. Separate write, read/decrypt and retention permissions. Keep independent catalog and key access; enforce explicit retention (initial recommendation: seven successful daily artifacts, subject to RPO and retention lock), never delete the last known verified copy, and alert on quota/missed runs. Test recovery without the original manager or DB hosts before production.

## Restore and cutover

```mermaid
flowchart LR
    Backup["Scoped dump · compression and encryption"] --> Store["Independently stored ciphertext and manifest"]
    Store --> Verify["Trust and integrity verification"]
    Verify --> Restore["Confirmed restore to an empty isolated target"]
    Restore --> Drill["Verify documents, indexes, credentials and app behavior"]
    Drill --> Cutover["Operator fences old writes and switches clients"]
    Restore -->|Unknown or partial| Isolate["Keep target isolated and reconcile"]
```

1. `backup import` accepts a protected local manifest/artifact or configured external backup reference and verifies trusted provenance; never fetch an arbitrary caller-supplied URL. Confirm available decrypt key, capacity, namespace, exact compatible Tools/server policy and expected FCV. Default to same release line and matching FCV. Stage immutable/reused ciphertext and verify the complete authenticated decrypt-to-discard and digest **before any DB writes**. Guard both passes against object substitution.
2. Require `--apply --plan-id` plus exact target/DB confirmation. Verify a new empty namespace, writable expected primary in HA, and an independent fence against application writes to the target. Restore only the approved source namespace into the target namespace through the qualified Tools path; never use `--drop`, oplog replay or user import here. Fail on tool/namespace errors. Disconnect may leave partial data; preserve and isolate the target, then inspect or retry on a fresh target. A restore never blindly overwrites production.
3. Validate expected collection definitions, indexes, representative records and actual application connectivity/queries using recovery credentials. Record archive ID and verification results separately. In a disaster, fence the old deployment before changing app connection profiles, then re-enable protection and take a fresh base backup. Drill a clean restore from independent storage and measure observed recovery-point age and complete time to application service (RPO/RTO), not only tool completion time.
