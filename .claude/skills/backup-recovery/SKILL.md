---
name: backup-recovery
description: Use when working on dbpilot backups, Percona Backup for MongoDB (PBM), point-in-time restore, oplog gaps, retention, R2 or S3 storage, restore drills or disaster recovery, or when data was deleted by mistake or a restore is stuck.
---

# Backup and recovery

**A backup counts only after it has been restored.** Restore to a **new** cluster. Never overwrite the only copy of the data.

## Backup rules

- Physical base backup daily, oplog slices every 1 minute (`pitr.oplogSpanMin: 1`, PBM's default is 10).
- Show the real restorable window. A gap is shown and alerted, never hidden. After a gap, take a new base backup.
- R2 does not support S3 Object Lock. Use R2 bucket locks through Cloudflare's API, and check that PBM can still update its own metadata files.
- Database servers hold storage keys that cannot change retention.

## Physical point-in-time restore

Do these **on the target cluster**, in order:

1. Confirm that the target is new or disposable, with the same major PSMDB version. Set `PBM_REPLSET_REMAPPING` if the replica set name differs.
2. Confirm that the time is in **UTC** and inside the window shown by `pbm list`.
3. Stop all clients from writing.
4. Every member is `PRIMARY` or `SECONDARY`, and every `pbm-agent` is OK.
5. On every node, `systemctl show mongod pbm-agent -p Restart` must not say `always` or `on-success`.
6. `pbm config --set pitr.enabled=false`
7. `pbm restore --time="YYYY-MM-DDTHH:MM:SS"`
8. Watch only with `pbm describe-restore <name> -c <config>`. **Run no other PBM command** and do not start `mongod`. It stops and starts several times.
9. On `done`: restart `mongod` on all nodes, then `pbm-agent` on all nodes when the cluster keeps the same storage.
10. `pbm config --force-resync -w`
11. Check the data: markers, counts, indexes, users.
12. Take a new base backup, then turn PITR on again.

dbpilot's own restore makes a **new** database, so it skips steps 10 and 12 and does not start `pbm-agent`: the agent would write into the bucket of the source. The new database gets its own bucket with `backup-setup`.

`partlyDone` means that some nodes failed. The cluster can start, and those nodes copy data from the others.

After step 9, MongoDB being offline until you start it is normal, not a failure.

## The marker test

Write `BEFORE`, wait, note the UTC time, wait, write `AFTER`, then drop the collection. Restore to the noted time. Pass: `BEFORE` exists and `AFTER` does not. Run it for every release. Steps: `docs/05-human-testing-guide.md`, Part A.

## Common mistakes

| Mistake | Result |
|---|---|
| Treating a replica as a backup | A delete reaches every node at once |
| Using local time | Restores the wrong moment |
| Skipping the new base backup | No valid recovery point after the restore |
| Reporting "uploaded" as "recoverable" | False safety. Show the last date a restore was proven |
