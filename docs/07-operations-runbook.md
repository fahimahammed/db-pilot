# 7. Operations runbook

> Everything here is built, but was not tried on real servers yet. The safety rules apply to any MongoDB replica set today.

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
5. If it is gone, delete it at your provider, then open the database, choose **Replace** on that server, and tick **The server is destroyed**. The new server joins without a vote until it has caught up. dbpilot refuses this while a second server has problems, because a change then could stop writes.
6. If the node was offline longer than the oplog window, it needs a full copy again. dbpilot shows this.

## R2. Two nodes are down

Writes stop on purpose. This protects your data.

1. Restore power or network to **either** missing server first. This is the safest fix, and the cluster recovers by itself.
2. Only if both are permanently destroyed, choose between:

| Option | Use when | Data loss |
|---|---|---|
| Guided recovery from the surviving node | It is healthy, and the others can never come back | Possible. The newest confirmed writes may be missing on this node |
| Restore from backup to new servers | The surviving node is damaged or badly behind | Up to the last archived oplog slice |

Compare the surviving node's last write time with the end of the backup window before choosing. The console shows both under **Writes have stopped**. Make sure that the destroyed servers cannot return: delete them at your provider.

Guided recovery in the console: an owner chooses the server that is left, ticks that the others are destroyed and types the database's name. dbpilot refuses while any other server answers. It first closes the firewall of the server that is left to the others, then makes it the only member. Afterwards use **Add servers** to get back to three. The old servers keep an old copy of the data and are never used again by dbpilot.

## R3. Data was deleted or changed by mistake

Failover does not help. Every node already has the mistake.

1. Stop the app or job that caused it.
2. Find the last good second from app logs or the audit log, in **UTC**.
3. Under **Backups**, open the database and restore that second to a **new** one. You need a free server.
4. Check the data there.
5. Copy back only the missing data, or move the app to the new cluster. Moving loses all writes made after the chosen time.
6. Keep the original until the owner of the data confirms the result.

## R4. All database servers are lost

1. Confirm that the old servers are off, so that they cannot accept writes later.
2. Create new servers and run preflight.
3. Under **Backups**, open the lost database and restore the last second of its window. The page suggests it. This does not need the old server.
4. Check data, users and indexes.
5. Allow the addresses of your applications, and give them the new address and CA file. The passwords of users are the old ones.
6. Set up backups for the new database at once, with another bucket.
7. Delete the lost database with the option that its server does not exist any more. Its backups stay.

## R5. The control server is lost

Your databases still run. You have no alerts, scheduled base backups or changes until this is fixed.

1. Make sure that the old controller is really off.
2. Create a new control VPS and install the **same** dbpilot version, with sections A and D of the [setup guide](./04-setup-guide.md). Do not start it yet.
3. Run `pnpm dbpilot controller restore`. It asks for the storage of the controller backup and for the recovery key. It refuses a computer that already has a database.
4. Copy the SSH key files that it names, if any, to the same place with `chmod 600`.
5. **Let the new control server in.** The firewall of each database server knows only the old one. If you allowed the new address for SSH earlier, skip this. Otherwise open the provider's web console of each database server, log in as `root`, and run:

   ```bash
   nft insert rule inet dbpilot input ip saddr <NEW_CONTROL_IP> tcp dport 22 accept
   ```

   Change your provider's own firewall too.
6. Start dbpilot with `pnpm start` and sign in. Then add or remove any allowed address on each database page. This writes the new address into the firewall for good. The command above lasts only until a restart.
7. Review failed operations and those marked "needs operator" before continuing them. Databases that were created after the last copy are not known.
8. If the old server may have been stolen or hacked, rotate all SSH keys, database passwords, storage keys and DNS tokens.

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
| A backup operation failed | Read its reason. Check storage access and free space, then press **Back up now**. dbpilot tries again after an hour |
| Changes of the last minutes cannot be restored | Look at `journalctl -u pbm-agent` on the server. After 15 minutes dbpilot makes a new base backup |
| Gap in the restore window | dbpilot makes a new base backup by itself. Times inside the gap cannot be restored |
| dbpilot cannot read the backup storage | Check R2 status and the keys. Fix it before the oplog window runs out. The window on the page is the last known one |
| Backups can be deleted with the key on the server | The bucket has no Object Lock. Turn it on, or use R2 |
| The controller copy has a problem | Open **Backups**, read the reason, and press **Save now** |

## R8. Physical restore is stuck

During a physical restore, Percona Backup stops MongoDB, replaces its data files and restarts it several times. MongoDB then stays **offline on purpose** until it is started again.

The restore operation of dbpilot does all of this alone, and continues after a lost connection. These steps are for looking at it by hand, or for a restore without dbpilot.

1. Do not start MongoDB or run other backup commands while it is in progress.
2. Check progress with `pbm describe-restore <name> -c <config>`. With dbpilot, the name is in `/var/lib/dbpilot/restore.json` and the config is `/etc/dbpilot/backup.yaml`.
3. On `done`, restart `mongod` and then `pbm-agent` on every node, resync the backup list, and take a new backup. After a restore by dbpilot, do **not** start the agent: it would write into the bucket of the old database. Set up backups with a new bucket.
4. On `error`, the new server has no usable data. Delete that database, and restore to another free server.
5. On `partlyDone`, the cluster can still start. Failed nodes copy their data from the others.

## R9. An alert email, or none at all

Emails come at most once a minute, grouped: new problems, problems that are still open (once a day), failovers, and solved ones. A problem must be seen twice in a row, so one slow answer sends nothing.

1. Open **Alerts**. Open problems are listed with the time they started.
2. Open **Logs**, choose the server, and search for the time or a word such as `error` or `election`.
3. **No email arrived, but there is a problem:** **Alerts** shows the last mail error. Send a test message after fixing it.
4. **The heartbeat service alerted you:** the controller is off, or it cannot reach the internet. Databases keep working. Start with R5 when the VPS is gone.

## R10. A dbpilot update failed

`dbpilot-update` already put the old version and the database copy back. **Users** in the console and `/var/lib/dbpilot-update/result.json` say why.

1. Read the new version's log: `journalctl --unit dbpilot.service --since "-15min"`.
2. Copies of the database from each update are in `/var/lib/dbpilot-update/backups/`. Two older releases stay in `/opt/dbpilot/releases/`.
3. To go back by hand: `sudo systemctl stop dbpilot`, `sudo ln -sfn releases/<old> /opt/dbpilot/current`, copy the matching `dbpilot.db` back with `sudo cp -a`, then `sudo systemctl start dbpilot`.

## R11. A weekly update was skipped

The email says why: a server was not healthy, a member was behind, the last backup was too old, or other work was running. Solve that. The next window tries again, or start it by hand under **Updates**.

## After every incident

- [ ] Cluster is back to three healthy nodes
- [ ] A new backup has succeeded
- [ ] Temporary access and firewall rules are removed
- [ ] Timeline, cause and data loss are written down
- [ ] One change is agreed that prevents it or finds it sooner
