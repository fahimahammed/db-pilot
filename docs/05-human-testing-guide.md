# 5. Human testing guide

How a person tests dbpilot by hand on real VPS servers. No Docker and no coding needed.

| Part | What it tests | Servers | Status |
|---|---|---|---|
| **A** | Percona Server, Percona Backup and R2, without dbpilot | 1 | Usable today. Commands follow Percona's documentation, but **we have not run them yet** |
| **B** | dbpilot, phase by phase | 1, 2, 3 or 4 | B0 to B4 are built. None passed on real servers yet. Server counts are database servers, **plus one control VPS** |

**Rules**

- Use throwaway servers and fake data. Several tests destroy data on purpose.
- Keep your provider's web console open in case you get locked out.
- Write results in the [test record](#test-record). A test without a record does not count.

---

## Part A: Backup trial on one VPS

This proves the most important assumption in the project: data can be restored to a chosen second. Prepare one database server and an R2 bucket using sections B and C of the [setup guide](./04-setup-guide.md). This part does not use dbpilot, so the control VPS is optional here and you may log in to the server from your PC.

MongoDB listens only on `localhost` during this trial, so it is never open to the internet. Run everything **on the VPS**.

### A1. Install

Run `uname -r` first. It must show 6.8. If it shows 6.19 or newer, fix the kernel before continuing ([steps for AWS](./08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb)).

```bash
sudo apt update && sudo apt install -y wget lsb-release gnupg
wget https://repo.percona.com/apt/percona-release_latest.$(lsb_release -sc)_all.deb
sudo apt install -y ./percona-release_latest.$(lsb_release -sc)_all.deb
sudo percona-release enable psmdb-80 release
sudo percona-release enable pbm release
sudo apt update
sudo apt install -y percona-server-mongodb percona-backup-mongodb
mongod --version && pbm version
```

✅ **Expect:** MongoDB 8.0.x and PBM 2.17 or newer.

### A2. Turn on replica set and login

```bash
sudo systemctl stop mongod
OWNER=$(stat -c '%U:%G' /var/lib/mongodb); echo "$OWNER"
openssl rand -base64 756 | sudo tee /etc/mongod.key >/dev/null
sudo chown "$OWNER" /etc/mongod.key && sudo chmod 400 /etc/mongod.key
sudo nano /etc/mongod.conf
```

Set these values. Edit existing sections and do not create duplicates:

```yaml
net:
  port: 27017
  bindIp: 127.0.0.1
security:
  authorization: enabled
  keyFile: /etc/mongod.key
replication:
  replSetName: lab
```

```bash
sudo systemctl start mongod && sudo systemctl status mongod --no-pager
mongosh --quiet --eval 'rs.initiate({_id:"lab",members:[{_id:0,host:"127.0.0.1:27017"}]})'
```

Create the administrator. MongoDB allows this once, from localhost only:

```bash
mongosh --quiet
```
```javascript
use admin
db.createUser({ user: "admin", pwd: passwordPrompt(), roles: ["root"] })
exit
```

✅ **Expect:** `mongosh -u admin -p` asks for the password, and `rs.status().members[0].stateStr` shows `PRIMARY`.

### A3. Connect the backup agent

Log in with `mongosh -u admin -p` and run:

```javascript
use admin
db.createRole({ role: "pbmAnyAction",
  privileges: [{ resource: { anyResource: true }, actions: ["anyAction"] }], roles: [] })
db.createUser({ user: "pbmuser", pwd: passwordPrompt(), roles: [
  { db: "admin", role: "readWrite", collection: "" },
  { db: "admin", role: "backup" }, { db: "admin", role: "clusterMonitor" },
  { db: "admin", role: "restore" }, { db: "admin", role: "pbmAnyAction" } ] })
```

Use only letters and numbers in this lab password, because special characters must be encoded in the address. Then edit the agent's settings with `sudo nano /etc/default/pbm-agent`:

```text
PBM_MONGODB_URI="mongodb://pbmuser:<PASSWORD>@localhost:27017/?authSource=admin"
```

Physical backup reads MongoDB's data files, so the agent must run as the same user as MongoDB. Compare them:

```bash
stat -c '%U %G' /var/lib/mongodb
systemctl show pbm-agent -p User -p Group
```

If they differ, run `sudo systemctl edit pbm-agent` and add the user and group from the first command:

```ini
[Service]
User=<USER>
Group=<GROUP>
```

Then:

```bash
sudo chown root:"$(stat -c '%G' /var/lib/mongodb)" /etc/default/pbm-agent
sudo chmod 640 /etc/default/pbm-agent
sudo systemctl daemon-reload && sudo systemctl restart pbm-agent
sudo journalctl -u pbm-agent -n 20 --no-pager
```

✅ **Expect:** no connection or permission errors.

### A4. Connect R2

Create `pbm.yaml` with `umask 077; nano ~/pbm.yaml`:

```yaml
storage:
  type: s3
  s3:
    region: auto
    endpointUrl: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
    bucket: dbpilot-lab
    prefix: trial
    credentials:
      access-key-id: <ACCESS_KEY_ID>
      secret-access-key: <SECRET_ACCESS_KEY>
pitr:
  enabled: false
  oplogSpanMin: 1
```

```bash
read -rsp 'pbmuser password: ' P; echo
export PBM_MONGODB_URI="mongodb://pbmuser:${P}@localhost:27017/?authSource=admin&replicaSet=lab"
pbm config --file ~/pbm.yaml
pbm status
```

✅ **Expect:** the agent shows `OK`, with no storage error.
If uploads fail, Percona suggests switching the storage type from `s3` to `minio`. Record which one worked, because dbpilot needs to know.

### A5. Take a backup and create markers

```bash
pbm backup --type=physical --wait
pbm config --set pitr.enabled=true
```

Wait 2 minutes, then log in with `mongosh -u admin -p`:

```javascript
use shop
db.orders.insertOne({ marker: "BEFORE", at: new Date() }, { writeConcern: { w: "majority" } })
```

Wait 30 seconds. Get the restore time in UTC and write it down:

```bash
date -u +%Y-%m-%dT%H:%M:%S
```

Wait another 30 seconds, then simulate an accident in `mongosh`:

```javascript
use shop
db.orders.insertOne({ marker: "AFTER", at: new Date() }, { writeConcern: { w: "majority" } })
db.orders.drop()
```

Wait 3 minutes, then run `pbm list`.

✅ **Expect:** the PITR range covers the time you wrote down.

### A6. Restore to that second

> This replaces all data on this server. MongoDB goes offline during the restore and stays offline until you start it.

Neither service may restart by itself during a restore:

```bash
systemctl show mongod -p Restart
systemctl show pbm-agent -p Restart
```

Neither may say `always` or `on-success`. Then:

```bash
pbm config --set pitr.enabled=false
date                                   # note the start time
pbm restore --time="<TIME_YOU_WROTE_DOWN>"
pbm describe-restore <RESTORE_NAME> -c ~/pbm.yaml     # repeat until status is done
sudo systemctl restart mongod
sudo systemctl restart pbm-agent
pbm config --force-resync -w
date                                   # note the end time
```

Run no other `pbm` command while the restore is running.

### A7. Check the result

```javascript
use shop
db.orders.find()
```

| Check | Pass |
|---|---|
| `BEFORE` is present | ☐ |
| `AFTER` is absent | ☐ |
| The `orders` collection exists again | ☐ |
| You can log in as `admin` | ☐ |

Finish with a new `pbm backup --type=physical --wait`, because a restore starts a new backup history.

**All four pass:** decisions D1 and D2 hold, so start [slice 0A](./plans/2026-12-16-phase-0a-foundation.md).
**Any fail:** stop and record it. Do not start coding until it is understood.

### A8. Clean up

```bash
rm -f ~/pbm.yaml; unset PBM_MONGODB_URI P
```

Delete the VPS, the `trial` folder in R2 and the R2 token.

---

## Part B: Testing dbpilot

*B0, B1 and B2 are usable today, the rest is target. Run each section after its phase is built. Run dbpilot on the control VPS. Server counts below do not include it.*

### B0. Phase 0: servers · 1 VPS

| # | Do this | Expect |
|---|---|---|
| 0.1 | Add the server in the console | The fingerprint matches the one from your provider's console |
| 0.2 | Choose "It does not match" for the fingerprint | Nothing is saved |
| 0.3 | Check the server | All blocking checks pass |
| 0.4 | On the database server run `sudo rm /etc/ssh/ssh_host_*`, `sudo dpkg-reconfigure openssh-server` and `sudo systemctl restart ssh`, then check again | Refused: the host key changed |
| 0.5 | Add a wrong IP | Clear timeout message in about 15 seconds |
| 0.6 | Invite a Viewer under **Users**, and sign in as them in a private browser window | They see the servers, but no button to add or check one |
| 0.7 | Close the SSH tunnel while the console is open, then open it again | The console says that it cannot reach the controller, then works again without a reload |

### B1. Phase 1: one node · 1 VPS

*Usable today. Follow section E of the [setup guide](./04-setup-guide.md). These are the first runs on a real server, so a failure here is a useful result. Record the failed step and its message.*

| # | Do this | Expect |
|---|---|---|
| 1.1 | Create a 1-node database | Healthy, and clearly labelled "not highly available" |
| 1.2 | Connect from your allowed IP | Works |
| 1.3 | Connect from a phone hotspot or another IP | Times out |
| 1.4 | Connect without TLS | Refused |
| 1.5 | Use a wrong password, then run `sudo grep -c '<that password>' /var/log/mongodb/mongod.log` in the provider's console | Refused, and the count is 0 |
| 1.6 | Use a user for `shop` to read another database | Refused |
| 1.7 | Reboot the VPS | Database returns by itself, and 1.3 still times out |
| 1.8 | Stop dbpilot halfway through an install, then start it | Resumes, or explains exactly what it needs |
| 1.9 | Press **Test the firewall** | Everyone is locked out for about a minute, then the operation succeeds |
| 1.10 | In the provider's console, as the `dbpilot` user: `sudo -n true` | Refused. dbpilot kept only its helper |
| 1.11 | Press **Renew now** under Certificate while an application is connected | The application keeps working |
| 1.12 | Change the number of connections | MongoDB restarts, and the application connects again |
| 1.13 | Remove an allowed address while an application there is connected | Its open connection stops too |
| 1.14 | Set up Cloudflare, use a DNS name, and connect with the `mongodb+srv` address | Works, and other records in the zone are unchanged |
| 1.15 | Import a dump, and compare the number of documents | The same as in the old database |
| 1.16 | Compare the numbers under **Now** with `top`, `df -h` and `free` on the server | About the same |
| 1.17 | Delete the database | Nobody can connect, the DNS records are gone, and `/var/lib/mongodb` still has its files |

### B2. Phase 2: backup · 2 VPS

*Usable today. Do Part A first. Follow "Set up backups" and "Restore" in section E of the [setup guide](./04-setup-guide.md). Test 2.1 is the gate of this phase: before it passes, no backup is trusted.*

| # | Do this | Expect |
|---|---|---|
| 2.0 | Set up backups, and wait 5 minutes | The window grows by itself, up to about a minute ago |
| 2.1 | Repeat the `BEFORE`/`AFTER` test and restore to the second VPS | Only `BEFORE` exists there. The original is unchanged |
| 2.2 | Pick a time outside the window | Refused, and the new server is not changed |
| 2.3 | Stop the agent on the database server for 20 minutes with `sudo systemctl stop pbm-agent`, in the provider's console, then start it | A problem is shown after 5 minutes. A gap, if there is one, is shown, and a new base backup runs by itself |
| 2.4 | Delete a protected backup using the database server's credentials | Refused by storage |
| 2.5 | Destroy the first VPS **and** your controller, then recover on new ones | Data and settings return. Record the total time |
| 2.6 | Stop dbpilot in the middle of a backup and of a restore, then start it | Both continue, and neither runs twice |
| 2.7 | Restore one base backup of a deleted database | Works |
| 2.8 | After a restore, on the new server as `root`: `ls /etc/default/pbm-agent /etc/dbpilot/backup.yaml` and `systemctl is-active pbm-agent` | No files, and not active. The new server has no key of the old bucket |
| 2.9 | Read `/var/lib/dbpilot/receipts`, the log of dbpilot and `journalctl -u pbm-agent`, and search for the secret access key | Not found |
| 2.10 | Change the retention to 8 days, and look at the lock rules of the bucket in Cloudflare | They are one day longer than the retention |

### B3. Phase 3: failover · 3 VPS

Run a small app that writes a numbered document every 100 ms with `w: "majority"` and logs each confirmed number.

| # | Do this | Expect |
|---|---|---|
| 3.1 | Create a 3-node cluster | 1 primary and 2 secondaries on different servers |
| 3.2 | Crash the primary with `echo o \| sudo tee /proc/sysrq-trigger`. Repeat with a normal stop from the provider's console | Writes resume. Target: within 30 seconds |
| 3.3 | Compare the app's log with the database | Every confirmed number exists |
| 3.4 | Power the server on again | It rejoins as a secondary |
| 3.5 | **Turn the controller off**, then repeat 3.2 | Failover still works |
| 3.6 | Power off two servers | Writes stop. dbpilot explains why and does not force anything |
| 3.7 | Grow a 1-node cluster to 3 while the app writes | No confirmed write is lost |
| 3.8 | Replace a destroyed server with a new one, with **The server is destroyed** ticked | Cluster returns to 3 healthy nodes. The console lists the change of the primary |
| 3.9 | **Switch the primary** while the app writes, then repeat 3.6 and follow runbook R2 to the end with **Go on with … only** | Switch: one short pause, no lost confirmed write. Recovery: refused while a second server answers, then a working database on the last server, with the others locked out by its firewall |

With only **2 VPS**, grow a one-server database by one, and confirm that the console says "Two servers, not highly available" and never calls it highly available. Stop the second server: writes go on. Stop the first one instead: writes stop.

For the 100 forced failovers of the Phase 3 gate, repeat 3.2 in a loop and keep every app log. A single missing confirmed number fails the gate.

### B4. Phase 4: production readiness

| # | Do this | Expect |
|---|---|---|
Built, not yet tried on real servers. Use a fresh Ubuntu 24.04 control VPS, a domain that points to it, and a real SMTP account.

| # | Do this | Expect |
|---|---|---|
| 4.0 | On the fresh control VPS: download a release and run `sudo sh install.sh --domain <yours>`. Then change one byte of the tarball and run it on a second fresh VPS | The first prints a setup code and `https://<yours>/` works with a real certificate. The second stops with "does not match the signed release" and installs nothing |
| 4.1 | Run a patch update under **Updates** on the database page while the app writes | Secondaries first, the primary last. One short pause and no lost confirmed write |
| 4.2 | Stop `mongod` on the second node while its update runs (`sudo systemctl stop mongod` at the right moment) | The update stops at that node. The others keep their version |
| 4.3 | Fill a test disk to 80% with `fallocate -l <size> /var/lib/mongodb/fill` | One email within 3 minutes. After `rm`, a "solved" email |
| 4.4 | Turn off the control VPS | The outside heartbeat service alerts you within its grace time |
| 4.5 | Set a weekly window one hour ahead, with no backup in the last 26 hours | The window skips and an email says why |
| 4.6 | On **Logs**, search the MongoDB log for `Election` after test 3.2 | The election lines appear. No password appears anywhere |
| 4.7 | Release a test version whose program does not start, and update to it | After about 90 seconds, the old version runs again on the old database. The console says why |
| 4.8 | Ask someone new to follow the setup guide alone | They connect an app without help |

---

## Test record

Copy this for every run and keep it in your notes or an issue.

```text
Test number:
Date and tester:
dbpilot version or commit:
Control VPS:           provider, region, CPU, memory
Database servers:      number, provider, region, CPU, memory, Ubuntu version
MongoDB and PBM:
Started / finished:
Result:                PASS / FAIL
What happened:
Logs or screenshots:   (remove passwords and IP addresses)
```

## When a test fails

1. Stop. Do not fix the server by hand yet.
2. Save the operation log and exact time.
3. Write down what you expected and what happened.
4. Repeat it once on fresh servers to see whether it happens again.
5. Open an issue using the test record. Add an automated test before fixing it.
