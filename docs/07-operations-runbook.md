# 7. Operations runbook

> **Target: Phase 4.** What to do when something goes wrong. Console steps describe planned behaviour. The safety rules apply to any MongoDB replica set today.

## First five minutes

1. Is the **application** affected, or only dbpilot? Databases keep working when dbpilot is off.
2. How many database servers are healthy?
3. What changed recently? Check the audit log.
4. Write down the time. You may need it for a restore.

```mermaid
flowchart TD
    A["Something is wrong"] --> B{"Can the app write?"}
    B -->|"Yes"| C{"Is dbpilot reachable?"}
    C -->|"No"| R5["R5 Controller lost"]
    C -->|"Yes"| D["Follow the alert's own section"]
    B -->|"No"| E{"How many of 3 nodes are up?"}
    E -->|"3"| R6["R6 Connection problem or full disk"]
    E -->|"2"| R1["R1 Wait for election, then check"]
    E -->|"1"| R2["R2 Majority lost"]
    E -->|"0"| R4["R4 Everything lost"]
    A --> F{"Wrong or deleted data?"}
    F -->|"Yes"| R3["R3 Restore to a time"]
```

## Never do these

- Never force a replica set change while other members might still be alive. You can end up with two diverged copies.
- Never delete a data folder to "fix" a member until two others are healthy.
- Never restore over the only copy of your data.
- Never turn off login or TLS to make something work.
- Never run two controllers for the same servers.

## R1. One node is down

1. A new primary is normally chosen within seconds. Confirm that the app can write.
2. You now have **no spare**. One more failure stops writes, so treat this as urgent.
3. Restart the server from your provider's console.
4. If it returns, wait until replication lag is near zero.
5. If it is gone, use **Replace member**. The new server joins without a vote until it has caught up.
6. If the node was offline longer than the oplog window, it needs a full copy again. dbpilot shows this.

## R2. Two nodes are down

Writes stop on purpose. This protects your data.

1. Restore power or network to **either** missing server first. This is the safest fix, and the cluster recovers by itself.
2. Only if both are permanently destroyed, choose between:

| Option | Use when | Data loss |
|---|---|---|
| Guided recovery from the surviving node | It is healthy, and the others can never come back | Possible. The newest confirmed writes may be missing on this node |
| Restore from backup to new servers | The surviving node is damaged or badly behind | Up to the last archived oplog slice |

Compare the surviving node's last write time with the end of the backup window before choosing. Make sure that the destroyed servers cannot return.

## R3. Data was deleted or changed by mistake

Failover does not help. Every node already has the mistake.

1. Stop the app or job that caused it.
2. Find the last good second from app logs or the audit log, in **UTC**.
3. Restore to a **new** cluster at that time.
4. Check the data there.
5. Copy back only the missing data, or move the app to the new cluster. Moving loses all writes made after the chosen time.
6. Keep the original until the owner of the data confirms the result.

## R4. All database servers are lost

1. Confirm that the old servers are off, so that they cannot accept writes later.
2. Create new servers and run preflight.
3. Restore the newest available time to a new cluster.
4. Check data, users and indexes.
5. Update DNS through dbpilot. The app address stays the same.
6. Take a new base backup immediately.

## R5. The control server is lost

Your databases still run. You have no alerts, scheduled base backups or changes until this is fixed.

1. Make sure that the old controller is really off.
2. Create a new control VPS and install the **same** dbpilot version.
3. Restore the controller backup with the offline recovery key.
4. Review operations marked "needs operator" before continuing them.
5. If the old server may have been stolen or hacked, rotate all SSH keys, database passwords, storage keys and DNS tokens.

## R6. Nodes are healthy but the app cannot write

| Check | Fix |
|---|---|
| Disk is full | Grow the volume. Never delete MongoDB files by hand |
| App IP changed | Update allowed clients |
| Connection limit reached | Reduce the app's pool size and look for leaked connections |
| Certificate expired | Renew it from the console |
| Password changed | Update the app's secret |

## R7. Backup alert

| Alert | Do |
|---|---|
| Backup failed | Check storage access and free space, then run a manual backup |
| Gap in the restore window | Run a manual base backup now. Times inside the gap cannot be restored |
| Storage unreachable | Check R2 status and the token. Fix it before the oplog window runs out |

## R8. Physical restore is stuck

During a physical restore, Percona Backup stops MongoDB, replaces its data files and restarts it several times. MongoDB then stays **offline on purpose** until it is started again.

1. Do not start MongoDB or run other backup commands while it is in progress.
2. Check progress with `pbm describe-restore <name> -c <config>`.
3. On `done`, restart `mongod` and then `pbm-agent` on every node, resync the backup list, and take a new backup.
4. On `partlyDone`, the cluster can still start. Failed nodes copy their data from the others.

## After every incident

- [ ] Cluster is back to three healthy nodes
- [ ] A new backup has succeeded
- [ ] Temporary access and firewall rules are removed
- [ ] Timeline, cause and data loss are written down
- [ ] One change is agreed that prevents it or finds it sooner
