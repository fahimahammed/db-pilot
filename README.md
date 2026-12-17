# dbpilot

Self-hosted MongoDB hosting and management. You run dbpilot on one **control server**. From its web console you create and manage MongoDB on your own servers: one node or a three-node replica set with automatic failover, TLS, firewall rules, users, backups with point-in-time restore, email alerts, and rolling updates.

> **Status.** The features are built and tested against simulated servers. They are still being proven on real servers. Use throwaway servers and fake data until you have passed the checks in [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md), and read [docs/06-production-deployment.md](./docs/06-production-deployment.md) before you put real data on it.

## Contents

1. [How it fits together](#1-how-it-fits-together)
2. [What you need](#2-what-you-need)
3. [Install dbpilot on the control server](#3-install-dbpilot-on-the-control-server)
4. [Prepare the database servers](#4-prepare-the-database-servers)
5. [Add the servers to dbpilot](#5-add-the-servers-to-dbpilot)
6. [Create and use a database](#6-create-and-use-a-database)
7. [Backups and restore](#7-backups-and-restore)
8. [Day-to-day](#8-day-to-day)
9. [Troubleshooting](#9-troubleshooting)
10. [Test servers on AWS](#10-test-servers-on-aws)
11. [Run from source](#11-run-from-source)
12. [More documentation](#12-more-documentation)

## How to read this guide

Every command box starts with the **place** where you type it:

| Label | Where | Example |
|---|---|---|
| **CONTROL** | A terminal on the control server | `ssh root@203.0.113.10` |
| **DB** | A terminal on a database server. Repeat on every database server | `ssh ubuntu@10.0.0.21` |
| **BROWSER** | The dbpilot web console | `https://dbpilot.example.com/` |
| **MAC** | Your own computer | |

Words you will meet:

- **Control server:** the server that runs dbpilot and the web console.
- **Database server:** a server that runs MongoDB. dbpilot installs MongoDB on it for you.
- **SSH:** a secure way to log in to a server and run commands. dbpilot uses it to manage database servers.
- **Private IP:** a server's address inside your provider's network. Servers use it to talk to each other.
- **Fingerprint:** a short code that identifies a server. You compare it once, so nobody can pose as your server.
- **Replica set:** three MongoDB servers that keep the same data. If one stops, another takes over.

Copy a command only after you replace anything in `<angle brackets>` with your own value.

## 1. How it fits together

```
Your PC (browser)  --HTTPS-->  Control server (dbpilot)  --SSH-->  Database servers (MongoDB)
                                                                          |
                                                                          +-- backups --> S3 or Cloudflare R2
```

- **Control server.** A separate Ubuntu server that runs dbpilot. Never install it on a database server, and never run two controllers for the same database servers.
- **Database servers.** One or three Ubuntu servers. dbpilot installs and manages MongoDB (Percona Server for MongoDB) on them over SSH.
- **MongoDB keeps running** if the control server is off. Failover and backups do not depend on it.
- **Docker is not needed.** dbpilot installs as a normal systemd service and brings its own Node.js.

How many servers do you need?

| Goal | Control | Database | Total |
|---|---|---|---|
| Try one node | 1 | 1 | 2 |
| Also test restore to another server | 1 | 2 | 3 |
| Test failover, or run production | 1 | 3 | 4 |

Two database servers are **not** highly available: when either one stops, writes stop. Use one or three.

**No servers yet?** The easiest way to get four test servers is the AWS guide in [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md). It creates them with commands, and then you continue here at section 3.

## 2. What you need

### Servers

| | Control server | Database server (testing) | Database server (production) |
|---|---|---|---|
| System | Ubuntu 24.04 LTS, x86_64 | Ubuntu 24.04 LTS, x86_64 | Ubuntu 24.04 LTS, x86_64 |
| CPU and memory | 2 vCPU, 4 GB | 2 vCPU, 4 GB | 4 or more vCPU, 16 GB or more |
| Disk | 40 GB SSD | 40 GB SSD | Separate SSD volume, at least 2 times your data, XFS |
| Access | `root` or a user with `sudo` | A user with `sudo`, SSH key login | Same |

Every **database** server also needs:

- **Kernel 6.8.** Kernels 6.19 to 7.0.13 can crash MongoDB, and a normal Ubuntu update can install one. Check with `uname -r` (see [step 4.2](#42-check-the-kernel-and-the-cpu)).
- **An `amd64` CPU with AVX.** `grep -c avx /proc/cpuinfo` must print more than 0. Some cheap plans hide AVX.
- **KVM or another full virtual machine.** Container-based plans (OpenVZ, LXC) do not allow the kernel settings MongoDB needs.
- **A fresh server.** dbpilot refuses a server that already runs MongoDB.
- **The same provider and region as the other database servers, with a private network between them.** Use different zones or hosts when you can.

### Accounts and a domain

| What | Needed for | When |
|---|---|---|
| A domain, such as `dbpilot.example.com`, with a DNS record you can edit | HTTPS for the console | Now |
| Cloudflare R2 or Amazon S3 | Backups | Before real use |
| Cloudflare DNS token (optional) | A `mongodb+srv://` name for the database | Later |
| SMTP email and a heartbeat service (optional) | Alerts | Later |

### Network ports

| From | To | Port | Why |
|---|---|---|---|
| Your browser | Control server | TCP 443 | Console |
| Internet | Control server | TCP 80 | Needed by Let's Encrypt for the certificate |
| Your PC | Control server | TCP 22 | SSH. Allow only your own IP |
| Control server | Every database server | TCP 22 | SSH management |
| Database servers | Each other | TCP 27017 | Replication |
| Your application | Every database server | TCP 27017 | Database access |
| Servers | Internet | TCP 443 | Packages and backups |

Never open 27017 to `0.0.0.0/0`. If your provider has its own firewall, the same rules must be allowed there too. dbpilot manages only the firewall inside each server.

Keep your provider's **web console** at hand. It is your way in if SSH or a firewall locks you out.

## 3. Install dbpilot on the control server

### 3.1 Point your domain at the server

At your DNS provider, create an `A` record for `dbpilot.example.com` with the control server's public IP. Then check that it worked.

**MAC**
```bash
dig +short dbpilot.example.com
```

It must print the control server's IP. If it prints nothing, wait a few minutes and try again.

### 3.2 Open the ports

In your provider's firewall, allow **80** and **443** from anywhere, and **22** only from your own IP. Port 80 is needed by Let's Encrypt. If it is blocked, Caddy cannot get a certificate and the browser shows `ERR_SSL_PROTOCOL_ERROR`.

### 3.3 Run the installer

Log in to the control server, then run the installer. Pick a version from the [releases page](https://github.com/fahimahammed/db-pilot/releases). Use **0.1.3 or newer**: 0.1.2 has no program files and cannot start.

**CONTROL**
```bash
v=0.1.3
curl -fLO "https://github.com/fahimahammed/db-pilot/releases/download/v$v/install.sh"
sudo sh install.sh --domain dbpilot.example.com "$v"
```

Before it changes anything, the installer checks that the release is signed with the dbpilot release key and that every file matches the signed list. It then:

- installs Caddy (HTTPS with an automatic certificate), `libatomic1` and a few tools,
- creates a `dbpilot` system user,
- installs dbpilot and its own Node.js in `/opt/dbpilot`,
- starts the services `dbpilot` and `dbpilot-update.path`.

It refuses to run on another system, on a server where dbpilot is already installed, or on a server whose Caddy already serves other sites.

✅ **You should see** at the end: `dbpilot 0.1.3 is installed.` and a **setup code**. Copy the code.

Check that both services run:

**CONTROL**
```bash
sudo systemctl is-active dbpilot caddy      # prints: active, active
```

### 3.4 Create the first owner

**BROWSER**

1. Open `https://dbpilot.example.com/`. The first visit can take a minute while the certificate is created.
2. Enter the setup code, your email and a password. The code works once.
3. Scan the QR code with an authenticator app and store the 10 backup codes. They are shown once.
4. Create a **recovery key** when the console asks, and keep it offline in two places. Without it, a lost `/etc/dbpilot/keys/master.key` makes the stored secrets unreadable.

Everyone needs two-factor sign-in. Invite others under **Users**. dbpilot gives you an invite code to send them yourself, because it sends no email.

### 3.5 Where things are

| What | Where |
|---|---|
| Program | `/opt/dbpilot` |
| Data (database, SSH keys) | `/var/lib/dbpilot` |
| Settings | `/etc/dbpilot/env` |
| Master key | `/etc/dbpilot/keys/master.key` (never keep it together with a database backup) |
| Log | `sudo journalctl --unit dbpilot.service` |

## 4. Prepare the database servers

Do 4.1 once. Do 4.2 to 4.5 on **every** database server.

### 4.1 Create dbpilot's SSH key

One key on the control server opens all database servers. The private key never leaves the control server.

**CONTROL**
```bash
sudo -u dbpilot mkdir -p -m 700 /var/lib/dbpilot/.ssh
sudo -u dbpilot ssh-keygen -t ed25519 -f /var/lib/dbpilot/.ssh/dbpilot_lab -C dbpilot-lab -N ""
sudo cat /var/lib/dbpilot/.ssh/dbpilot_lab.pub
```

Copy the one line that starts with `ssh-ed25519`. Only ever print the `.pub` file. Never print or paste the private key `dbpilot_lab`.

### 4.2 Check the kernel and the CPU

**DB**
```bash
. /etc/os-release && echo "$PRETTY_NAME"      # Ubuntu 24.04
uname -rm                                      # kernel 6.8.x and x86_64
grep -c avx /proc/cpuinfo                      # more than 0
timedatectl show -p NTPSynchronized --value    # yes
df -hT /                                       # free space and filesystem
```

If `uname -r` shows 6.19 or newer, fix it **before** you go on. This removes the newer kernel, so use it only on a new, empty server running the AWS kernel:

**DB**
```bash
sudo apt update && sudo apt install -y linux-aws-lts-24.04
ls /boot/vmlinuz-6.8*                          # must list a 6.8 kernel before you continue
sudo apt purge linux-aws linux-image-aws linux-headers-aws
dpkg -l 'linux-image-*' | grep ^ii             # list the installed kernels
sudo apt purge <EACH_INSTALLED_IMAGE_NEWER_THAN_6.8>
sudo update-grub && sudo reboot
```

Answer **No** if asked whether to abort removing the running kernel. Never remove the 6.8 kernel. After the reboot, `uname -r` must show `6.8.0-...-aws`. For other providers, install `linux-generic` and start kernel 6.8. More in [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb).

### 4.3 Create the management user

Paste the public key from step 4.1 in place of `<PUBLIC_KEY_LINE>`.

**DB**
```bash
sudo adduser --disabled-password --gecos "" dbpilot
sudo install -d -m 700 -o dbpilot -g dbpilot /home/dbpilot/.ssh
echo '<PUBLIC_KEY_LINE>' | sudo tee /home/dbpilot/.ssh/authorized_keys
sudo chown dbpilot:dbpilot /home/dbpilot/.ssh/authorized_keys
sudo chmod 600 /home/dbpilot/.ssh/authorized_keys
echo 'dbpilot ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/dbpilot-lab
sudo chmod 440 /etc/sudoers.d/dbpilot-lab
sudo visudo -c
```

✅ **You should see:** `/etc/sudoers: parsed OK`.

Keep the file name `dbpilot-lab`. When the database is ready, dbpilot removes it, and that user can then run only dbpilot's own helper. Keep your own login and your provider's web console as another way in.

### 4.4 Write down the server's real fingerprint

Use your provider's **web console**, not SSH, so that the value can be trusted.

**DB**
```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

On AWS EC2 you can read it from the system log instead (see [docs/08, step 4](./docs/08-aws-ec2-testing.md#step-4-get-the-trusted-fingerprints)). You compare it with what dbpilot shows in the next section.

### 4.5 Test the login

**CONTROL**
```bash
sudo -u dbpilot ssh -i /var/lib/dbpilot/.ssh/dbpilot_lab dbpilot@<DB_PRIVATE_IP> 'sudo -n true && echo READY'
```

✅ **You should see:** `READY`. If it times out, check the provider's firewall: port 22 must be open from the control server. If you see `Permission denied (publickey)`, repeat step 4.3.

## 5. Add the servers to dbpilot

Use the **private** IP of each database server whenever you have one.

**BROWSER:** open **Servers** and choose **Add a server**. Enter a name (`db1`), the address, the user `dbpilot` and the key. Pick the key file on the control server, `/var/lib/dbpilot/.ssh/dbpilot_lab`, or paste a key from your PC (dbpilot stores it encrypted).

**Or on CONTROL:**
```bash
sudo -u dbpilot dbpilot server add --name db1 --host <DB_PRIVATE_IP> --user dbpilot --key /var/lib/dbpilot/.ssh/dbpilot_lab
sudo -u dbpilot dbpilot server check db1
```

dbpilot shows the server's fingerprint and asks you to confirm it. Accept it **only** if it matches the one from step 4.4. Then run **Check**. A check only reads from the server. Every blocking check must pass before you can create a database. Repeat for each database server.

For three servers, give each a **place** under **Servers**, such as `hetzner fsn1-dc14` or `aws ap-southeast-1a`. dbpilot asks you to confirm when two servers of one database share a place, and refuses one machine twice.

## 6. Create and use a database

### One server

**BROWSER**

1. Open **Databases** and choose **Create database**. Enter a name and the server's own IPv4 address (`ip -4 addr` on the server shows it). If applications use a different public address, as on AWS EC2, enter that too.
2. Read what will change, then confirm. The operation page shows every step. It takes some minutes, and you can close the page.
3. If a step fails, read the reason, solve it, and press **Continue**. dbpilot checks every step again and repeats only what is missing.
4. Run **Test the firewall** once before real use. It locks everyone out for about a minute to prove the server returns on its own.
5. Add a database user. The full connection address with its password is shown **once**. Store it.
6. Under **Who can connect**, allow the address of your application. Until then nobody can connect. Allow the same address in your provider's firewall.
7. Download the CA file and connect.

**MAC**
```bash
mongosh "<the address you stored>" --tlsCAFile ./mydb-ca.pem
```

### Three servers, highly available

When one server stops, another becomes primary within seconds. Applications see a short pause in writes, and writes sent with `w: "majority"` are never lost.

1. The three servers must reach each other on port 27017 over their private addresses. The check before creation says which server cannot reach which.
2. Choose **Three servers, highly available** when you create the database. Or open a one-server database and use **Add servers**. A new server copies all data while the database keeps working, and gets a vote only when it has everything. With much data this takes hours.
3. The database page lists the servers with their state, delay and vote, and every change of the primary.

Useful actions on the database page:

- **Switch the primary** before work on the primary's server. Nothing restarts.
- **Replace** a server that is broken or that you want to move. If the old one is destroyed, tick that box and delete it at your provider first.
- **Remove** a server only when you want fewer. Two remaining servers are not highly available.

If two of three servers stop for good, writes stop. dbpilot never forces a replica set. It explains the choice and waits for you ([runbook R2](./docs/07-operations-runbook.md#r2-two-nodes-are-down)).

### Use a name instead of an IP address (optional)

1. In Cloudflare, create an API token with **Zone: Read** and **DNS: Edit** for one zone only.
2. Save the zone and the token under **DNS**. The token is stored encrypted.
3. Open the database and choose **Use a DNS name**. dbpilot makes a new certificate, publishes the records and renames the member.
4. Use the new `mongodb+srv://` address from the database page, with the same users and passwords.

### Import existing data (optional)

1. Dump the old database (**MAC**): `mongodump --uri "<old address>" --db <database> --archive=old.archive.gz --gzip`
2. Copy it to the control server (**MAC**): `scp old.archive.gz <your-user>@<CONTROL_IP>:/tmp/`
3. Put it in dbpilot's import folder (**CONTROL**): `sudo install -m 600 -o dbpilot -g dbpilot /tmp/old.archive.gz /var/lib/dbpilot/imports/`
4. On the database page, choose the file, the database in it, and a new, empty database name.
5. Delete the file afterwards. It holds your data unencrypted.

Users and passwords are not imported. Stop writes to the old database before the dump, because later changes are not copied.

### Delete a database

Type its name to confirm. MongoDB stops and the firewall closes. The data files stay in `/var/lib/mongodb`, and the server cannot hold another database until you install Ubuntu again. With backups, dbpilot offers a last backup. Backups of a deleted database stay in the bucket. Delete the bucket yourself when you no longer need them.

## 7. Backups and restore

Each database needs its own bucket and key, because the key is also stored on its server. A backup only counts after it has been restored.

### 7.1 Prepare storage

**Cloudflare R2:**

1. Create a bucket used for nothing else, such as `dbpilot-mydb`.
2. Create an R2 API token with **Object Read & Write** on that bucket only. It gives an access key ID and a secret access key.
3. Create a Cloudflare API token with the account permission **Workers R2 Storage: Edit**. dbpilot locks the backups with it. It stays encrypted on the control server.
4. The endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` and the region is `auto`.

**Amazon S3:** create the bucket with Object Lock on and a default retention in compliance mode of at least your retention days. Use a key that can read, write, list and delete objects and read the lock settings. The endpoint is `https://s3.<REGION>.amazonaws.com`.

### 7.2 Set up backups

**BROWSER**

1. Open the database and choose **Set up backups**. Enter the endpoint, bucket and keys. dbpilot writes, reads, lists and deletes a test file first.
2. It installs Percona Backup for MongoDB, locks the bucket and makes the first backup.
3. A base backup runs every day at the chosen time (UTC), and changes are saved about every minute. **What can be restored** under **Backups** shows the real window. The default retention is 7 days.

### 7.3 Restore

A restore always goes to a **new** database on an unused server. The old one is untouched.

1. Add and check a free server. Its disk needs about 1.3 times the size of the data.
2. Under **Backups**, choose a second in **UTC**, or one base backup.
3. Choose the new name and server, and press **Restore**.
4. At the end, dbpilot counts collections, documents, indexes and users, and checks that nothing is newer than the chosen second.
5. Allow client addresses, set up a DNS name and set up backups with **another** bucket on the new database. Give applications the new address and CA file.

Do a restore drill every month and delete the new database afterwards. More in [docs/07-operations-runbook.md](./docs/07-operations-runbook.md).

### 7.4 Back up the controller

Under **Backups**, save a storage for **This controller** (you need a recovery key first). dbpilot then saves its own database every hour and after every operation, encrypted. Keep offline, with the recovery key: the address, bucket and keys of this storage. SSH keys that are only files on the control server are not in the copy, so keep `/var/lib/dbpilot/.ssh/dbpilot_lab` somewhere safe too.

## 8. Day-to-day

### Alerts, logs and updates

- **Alerts.** Under **Alerts**, add an SMTP server for email and, optionally, a heartbeat URL that an outside monitor watches, so you know when the control server itself stops. Send a test message.
- **Logs.** Under **Logs**, read a server's MongoDB or backup log on demand. Passwords and keys are removed.
- **Update a database.** Open the database and choose **Updates**. dbpilot updates secondaries one at a time, steps the primary down, then updates it. Expect one short pause in writes.
- **Update dbpilot.** Use **Users** in the console, or run `sudo dbpilot-update 1.1.0` on the control server. Every release is checked against its signature first. If the new version does not start, dbpilot goes back to the old one and restores the database copy it made.

### Commands on the control server

| Task | Command |
|---|---|
| Run a CLI command | `sudo -u dbpilot dbpilot <command>` (`dbpilot --help` lists them) |
| Read the log | `sudo journalctl --unit dbpilot.service -n 50 --no-pager` |
| Restart | `sudo systemctl restart dbpilot` |
| Update dbpilot | `sudo dbpilot-update <version>` |
| Lost password, authenticator or backup codes | `sudo -u dbpilot dbpilot user reset <email>` (prints an invite code) |
| Lost `master.key` | `sudo -u dbpilot dbpilot key recover` (asks for the recovery key) |
| Lost control server | `dbpilot controller restore` on a new one, see [runbook R5](./docs/07-operations-runbook.md#r5-the-control-server-is-lost) |

### Remove dbpilot from the control server

Only on a server with nothing you need. This does not touch your database servers.

**CONTROL**
```bash
sudo systemctl disable --now dbpilot.service dbpilot-update.path
sudo rm -f /etc/systemd/system/dbpilot.service /etc/systemd/system/dbpilot-update.path /etc/systemd/system/dbpilot-update.service /usr/local/bin/dbpilot /usr/local/sbin/dbpilot-update
sudo systemctl daemon-reload
sudo rm -rf /opt/dbpilot /var/lib/dbpilot /var/lib/dbpilot-update /etc/dbpilot
```

The installer refuses to run again while `/opt/dbpilot/current` or `/var/lib/dbpilot/dbpilot.db` exist.

### Security notes

- Open 443 and 80 on the control server, and 22 only for your own IP. Operators should use a VPN or allowed IPs for the console.
- Compare every server's fingerprint with your provider's console before you accept it.
- Store the recovery key and the 10 backup codes offline.
- Give each application its own database user, limited to its own database.

## 9. Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| `ERR_SSL_PROTOCOL_ERROR` in the browser | No certificate yet. Port 80 or 443 blocked, DNS wrong, or a Let's Encrypt rate limit | Open 80 and 443 to the internet, check `dig +short <domain>`, then read `sudo journalctl -u caddy -n 50 --no-pager \| grep -iE "obtain\|error"`. `HTTP 429` means wait up to an hour. Hard-refresh the browser or use a private window |
| `libatomic.so.1: cannot open shared object file` | Old installer on a minimal image | `sudo apt-get install -y libatomic1`, or use release 0.1.3 or newer |
| `Cannot find module .../src/main.ts` | Release 0.1.2 has no program files | Remove the install ([section 8](#remove-dbpilot-from-the-control-server)) and install 0.1.3 or newer |
| `dbpilot is already installed here` | An earlier install exists | Update with `sudo dbpilot-update <version>`, or remove it first |
| dbpilot service does not start | See the log | `sudo journalctl -u dbpilot -n 30 --no-pager` |
| `Permission denied (publickey)` adding a server | Wrong user, key or file permissions | Repeat step 4.3 and the test in 4.5 |
| `sudo: a password is required` | Missing sudoers file | Repeat step 4.3 |
| Fingerprint does not match | Server was reinstalled, or the connection is intercepted | Stop. Compare again using the provider's web console |
| Connection to a database server times out | Provider firewall | Allow port 22 from the control server |
| Kernel is 6.19 or newer | Updates installed a newer kernel | [Step 4.2](#42-check-the-kernel-and-the-cpu) |
| AVX check prints 0 | The plan hides CPU features | Choose another plan or provider |
| Creation fails with `ufw firewall is active` | Two firewalls would conflict | `sudo ufw disable` on that server, then press **Continue** |
| An application times out | Its address is not allowed | Allow it on the database page **and** in the provider's firewall |
| Bucket lock warning | The API token cannot change bucket locks | Check the token, then set up backups again |
| `Operation timed out` on SSH to a cloud server | Your own IP changed and the firewall allows only the old one | Update the allowed IP in the provider's firewall |

## 10. Test servers on AWS

Do not have servers yet? [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md) is a step-by-step guide that creates the control server and three database servers on AWS EC2 with one SSH key. It uses short `make` commands, and installs everything inside the project folder. The short version, on **MAC**:

```bash
cd infra/aws-lab
make setup && make aws-bootstrap aws-use-bootstrap key config open-web
make up
make ssh-config && make servers
./fix-kernel.sh db1 && ./fix-kernel.sh db2 && ./fix-kernel.sh db3
```

Then continue at [section 3](#3-install-dbpilot-on-the-control-server) here. The lab already did steps 4.1 and 4.3 for you (`make servers`) and the kernel fix (4.2). Give dbpilot the **private** IPs, and `make destroy` when you finish, because servers cost money while they run. Reference for every `make` command: [infra/aws-lab/README.md](./infra/aws-lab/README.md).

## 11. Run from source

For development. Needs Node.js 26 and pnpm 12. Nothing is installed globally; tools stay in the project folder.

```bash
git clone https://github.com/fahimahammed/db-pilot.git && cd db-pilot
pnpm install --frozen-lockfile
pnpm build
pnpm start          # console on http://127.0.0.1:3000, setup code printed once
```

On a server, open the console through a tunnel: `ssh -L 3000:127.0.0.1:3000 <user>@<CONTROL_IP>`.

Checks: `pnpm typecheck`, `pnpm test`, `pnpm test:e2e`.

To publish a release, see [docs/09-github-release.md](./docs/09-github-release.md).

## 12. More documentation

| Page | Use |
|---|---|
| [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md) | Create 4 test servers on AWS, step by step |
| [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md) | Tests to run by hand on real servers |
| [docs/06-production-deployment.md](./docs/06-production-deployment.md) | Going to production |
| [docs/07-operations-runbook.md](./docs/07-operations-runbook.md) | Failures, restores and recovery |
| [docs/09-github-release.md](./docs/09-github-release.md) | Publish a new dbpilot release |
| [infra/aws-lab/README.md](./infra/aws-lab/README.md) | Every `make` command of the AWS lab |
| [dbpilot.md](./dbpilot.md) | Requirements, decisions and architecture |
