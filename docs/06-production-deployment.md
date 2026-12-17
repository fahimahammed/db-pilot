# 6. Production deployment

> **Built, not yet proven.** Phase 4 is built, but tests 4.0 to 4.8 of the [testing guide](./05-human-testing-guide.md) and the outside security review have not passed. Do not put data here that you cannot lose until they do.

## The minimum production setup

```mermaid
flowchart TB
    U["Operators on VPN"] --> C["Control VPS<br/>dbpilot"]
    H["External heartbeat"] -.-> C
    subgraph Net["Private network, one region"]
        A["db1, zone A"]
        B["db2, zone B"]
        D["db3, zone C"]
    end
    App["Application servers"] ==>|"TLS"| Net
    C -->|"SSH and TLS"| Net
    Net --> R[("R2 bucket<br/>locked backups")]
    C --> S[("Second bucket<br/>controller backups")]
    K["Recovery key<br/>stored offline"]
```

| Rule | Why |
|---|---|
| 3 database servers on different physical hosts or zones | One failure leaves a majority |
| Control server is its own VPS, not shared with a database or with testing | Backups and alerts must always run, and a test must never reach production |
| Backups are with a different provider or region from the servers | One provider problem must not remove both |
| Controller backups use a separate bucket and credentials | A stolen database server cannot touch them |
| Recovery key is stored offline in two places | Without it, a controller backup cannot be opened |
| Operators reach the console through a VPN or allowed IPs | The controller can reach every database |

## Step 1: Prepare

- [ ] Servers meet the production sizes in [requirements](../README.md#2-what-you-need)
- [ ] Data is on a separate SSD volume formatted as XFS
- [ ] Every database server runs kernel 6.8, also after a reboot
- [ ] Private network works between all three servers
- [ ] Provider firewall allows only the listed ports
- [ ] Domain, email and heartbeat accounts are ready
- [ ] Two people can sign in to the VPS provider, Cloudflare and the password manager

**Format the data volume.** This erases the volume, so check its name with `lsblk` first:

```bash
lsblk -f
sudo mkfs.xfs /dev/<EMPTY_DATA_VOLUME>
sudo mkdir -p /var/lib/mongodb
echo "UUID=$(sudo blkid -s UUID -o value /dev/<EMPTY_DATA_VOLUME>) /var/lib/mongodb xfs defaults,noatime,nofail 0 2" | sudo tee -a /etc/fstab
sudo mount -a && findmnt /var/lib/mongodb
```

Because of `nofail`, the server still boots if the volume is missing. dbpilot must therefore make the MongoDB service require this mount, so that MongoDB never starts on an empty folder.

## Step 2: Install the controller

1. Create an Ubuntu 24.04 VPS and turn on automatic security updates.
2. Point `dbpilot.example.com` to it, then run the installer as in [README, section 3](../README.md#3-install-dbpilot-on-the-control-server). It checks the signature and every file before it installs anything.
3. Open `https://dbpilot.example.com` and create the owner account with the setup code it printed.
4. Turn on 2FA and save the backup codes.
5. Download the recovery key and store it offline in two places.
6. Add a second Owner, so one lost phone does not lock everyone out.
7. Set up the controller backup. Under **Alerts**, set up email and the heartbeat, and send a test message.
8. On each database page, choose a weekly update window when your traffic is lowest.

**Stop if any test message does not arrive.** An untested alert is not an alert.

## Step 3: Create the cluster

1. Add the three servers and compare every fingerprint using the provider's console.
2. Fix all preflight warnings. In production, treat warnings as errors.
3. Add R2 storage and turn on delete protection.
4. Choose **3 nodes** and the recommended MongoDB version.
5. Set daily backups, at least 7 days of retention, and a weekly maintenance window at your quietest hour.
6. Review the plan and approve it.

## Step 4: Prove it before real data

| Test from the [testing guide](./05-human-testing-guide.md) | Pass |
|---|---|
| 1.3 A blocked IP cannot connect | ☐ |
| 1.4 A connection without TLS is refused | ☐ |
| 2.1 Restore to a chosen second on a separate server | ☐ |
| 3.2 and 3.3 Primary power-off with no lost confirmed writes | ☐ |
| 3.5 Failover with the controller off | ☐ |
| 4.4 Heartbeat alert when the controller is off | ☐ |
| A load test with your real traffic pattern keeps CPU under 60% | ☐ |

All must pass on **these** servers, not only in the lab.

## Step 5: Connect the application

```text
mongodb+srv://<user>@<cluster>.db.example.com/<database>?w=majority&retryWrites=true&maxPoolSize=<SIZE>
```

- [ ] Each application has its own user, limited to its own database
- [ ] Password comes from your secret manager, not from code
- [ ] The app trusts the cluster's CA file and never turns off certificate checks
- [ ] Pool size × number of app instances is below 80% of the connection limit
- [ ] The app survives a 30-second write pause without crashing
- [ ] Actions such as payments are safe to repeat

## Step 6: Go live

**New application:** open traffic gradually and watch for one hour.

**Existing database:** use live migration (Phase 5), or a dump with planned downtime.

| When | Do |
|---|---|
| 1 week before | Full practice run. Measure the write pause |
| 1 day before | Confirm backups, lag, people and rollback decision |
| Cutover | Pause writes, finish the sync, verify data, switch the address |
| First hour | Watch errors, connections, slow queries and lag |
| First week | Keep the old database read-only |

> **Rollback limit:** once the new database accepts writes, going back to the old one loses those writes. Agree beforehand who decides and by when.

## After go-live

| How often | Task |
|---|---|
| Daily | Read alerts and check that the last backup succeeded |
| Weekly | Review disk growth, slow queries and update results |
| Monthly | Restore drill. Record the real recovery time |
| Every 3 months | Review users and tokens, rotate keys, practise losing the controller |
| Yearly | Full disaster rehearsal on new servers |

## Do not go live if

- A restore has never been tested on this setup
- Any server shares a physical host or zone with another, without a written decision to accept it
- Only one person has access or the recovery key
- Alerts go to an inbox nobody reads
- The controller shares a server with a database or a test setup
