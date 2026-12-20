<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/logo-on-dark.svg">
    <img src="./docs/brand/logo-on-light.svg" alt="dbpilot" height="56">
  </picture>
</p>

# dbpilot

Self-hosted MongoDB hosting and management. You run dbpilot on one **control server**. From its web console you create and manage MongoDB on your own servers: one node or a three-node replica set with automatic failover, TLS, firewall rules, users, backups with point-in-time restore, email alerts, and rolling updates.

> **Status.** The features are built and tested against simulated servers. They are still being proven on real servers. Use throwaway servers and fake data until you have passed the checks in [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md), and read [docs/06-production-deployment.md](./docs/06-production-deployment.md) before you put real data on it.

## Quick install (any VPS, AWS EC2 or bare-metal Ubuntu server)

**Supported:** Ubuntu 24.04 LTS on `x86_64`, for the control server and every database server. The installer stops on any other system (Debian, Rocky, Amazon Linux, Ubuntu 22.04, ARM). On another distribution, create an Ubuntu 24.04 server instead. Docker is not needed.

1. Create an Ubuntu 24.04 server with 2 vCPU, 4 GB RAM and 40 GB disk. On EC2 give it an Elastic IP.
2. Point a DNS `A` record (for example `dbpilot.example.com`) at its public IP. For a quick test, use `<ip-with-dashes>.sslip.io`.
3. Open TCP **80** and **443** to the internet and **22** to your own IP only (provider firewall or EC2 security group).
4. Log in over SSH and run:

```bash
v=0.1.3   # use 0.1.3 or newer, see the releases page
curl -fLO "https://github.com/fahimahammed/db-pilot/releases/download/v$v/install.sh"
sudo sh install.sh --domain dbpilot.example.com "$v"
```

5. Copy the **setup code** it prints, open `https://dbpilot.example.com/`, and create the first owner ([3.4](#34-create-the-first-owner)).
6. Prepare your database servers ([section 4](#4-prepare-the-database-servers)) and add them ([section 5](#5-add-the-servers-to-dbpilot)).

The sections below explain each step, with checks and fixes.

## Which installation do you need?

| You want to | Where it runs | Follow |
|---|---|---|
| Run dbpilot for real (or for a real test) | An Ubuntu 24.04 VPS from any provider, EC2 included | [2. What you need](#2-what-you-need), then [3. Install dbpilot](#3-install-dbpilot-on-the-control-server) |
| Get the database servers ready | Each Ubuntu 24.04 database server | [4. Prepare the database servers](#4-prepare-the-database-servers) |
| Use AWS EC2 for the servers | AWS EC2 | [10. Test servers on AWS](#10-test-servers-on-aws) |
| Work on the code, run the tests, or try the console locally | Your Mac or Linux PC (Windows: WSL 2) | [11. Run from source](#11-run-from-source) |
| Publish a signed release | GitHub Actions | [docs/09-github-release.md](./docs/09-github-release.md) |
| Update or remove an installed dbpilot | The control server | [8. Day-to-day](#8-day-to-day), [Remove dbpilot](#remove-dbpilot-from-the-control-server) |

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
| **CONTROL** | A terminal on the control server | `ssh dbp-control` |
| **DB** | A terminal on a database server. Repeat on every database server | `ssh dbp-db1` |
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

**Any VPS works.** Hetzner, DigitalOcean, AWS EC2 or another provider: this guide is the same for all of them, and [2.4](#24-what-differs-between-providers) lists the few settings that differ. On EC2, see [10. Test servers on AWS](#10-test-servers-on-aws) for the settings to use.

## 2. What you need

dbpilot needs ordinary Ubuntu servers that you can reach over SSH: a **VPS** from any provider, such as Hetzner, DigitalOcean, Vultr, Linode, OVH or AWS EC2. An EC2 instance is used exactly like any other VPS. Only a few provider settings differ ([2.4](#24-what-differs-between-providers)).

### 2.1 Servers

| | Control server | Database server (testing) | Database server (production) |
|---|---|---|---|
| System | Ubuntu 24.04 LTS, x86_64 | Ubuntu 24.04 LTS, x86_64 | Ubuntu 24.04 LTS, x86_64 |
| CPU and memory | 2 vCPU, 4 GB | 2 vCPU, 4 GB | 4 or more vCPU, 16 GB or more |
| Disk | 40 GB SSD | 40 GB SSD | Separate SSD volume, at least 2 times your data, XFS |
| SSH key | The **control key** | The **database key** | The database key |

Every **database** server also needs:

- **Kernel 6.8.** Kernels 6.19 to 7.0.13 can crash MongoDB, and a normal Ubuntu update can install one. Check with `uname -r` (see [step 4.3](#43-check-the-kernel-and-the-cpu)).
- **An `amd64` CPU with AVX.** `grep -c avx /proc/cpuinfo` must print more than 0. Some cheap plans hide AVX.
- **KVM or another full virtual machine.** Container-based plans (OpenVZ, LXC) do not allow the kernel settings MongoDB needs.
- **A fresh server.** dbpilot refuses a server that already runs MongoDB.
- **The same provider and region as the other database servers, with a private network between them.** Use different zones or hosts when you can.

### 2.2 The two SSH keys

Use two keys, made on your own computer:

| Key | Opens | Who uses it |
|---|---|---|
| `~/.ssh/dbpilot-control` | The control server | You, to install and run dbpilot |
| `~/.ssh/dbpilot-db` | Every database server | You, to prepare them (section 4), and dbpilot on the control server, to manage them (it gets a copy in [step 4.1](#41-give-dbpilot-the-database-key)) |

Keeping them apart means dbpilot holds only the key to the database servers, and the key to the control server stays with you.

**MAC**
```bash
ssh-keygen -t ed25519 -f ~/.ssh/dbpilot-control -C dbpilot-control -N ""
ssh-keygen -t ed25519 -f ~/.ssh/dbpilot-db -C dbpilot-db -N ""
```

Upload the two **public** keys (`.pub`) to your provider (Hetzner: **Security, SSH keys**. DigitalOcean: **Settings, Security**. EC2: **Key pairs, Import key pair**). When you create a server, choose `dbpilot-control` for the control server and `dbpilot-db` for every database server. Never upload or paste the files without `.pub`.

### 2.3 SSH from your computer

Let only the control server accept SSH from the internet, and reach the database servers **through** it. Add this to `~/.ssh/config` on your computer, with your own addresses:

**MAC**
```
Host dbp-control
  HostName <CONTROL_PUBLIC_IP>
  User <LOGIN_USER>
  IdentityFile ~/.ssh/dbpilot-control
  IdentitiesOnly yes

Host dbp-db1
  HostName <DB1_PRIVATE_IP>
  User <LOGIN_USER>
  IdentityFile ~/.ssh/dbpilot-db
  IdentitiesOnly yes
  ProxyJump dbp-control
```

Add `dbp-db2` and `dbp-db3` the same way. `<LOGIN_USER>` is `root` or `ubuntu`, see [2.4](#24-what-differs-between-providers). Then `ssh dbp-control` and `ssh dbp-db1` log you in. Do not use `ssh -i KEY -J ...`: it sends the key only to the last server, so the control server answers `Permission denied (publickey)`.

If you do not want a jump host yet, the database servers can keep SSH open to your own IP only. Then use their public IPs in `HostName` and leave out `ProxyJump`.

### 2.4 What differs between providers

| | Hetzner Cloud | DigitalOcean | AWS EC2 | Other VPS |
|---|---|---|---|---|
| First login user | `root` | `root` | `ubuntu` | Usually `root` |
| Private network | Create a **Network** and attach every server | A **VPC** per region, automatic | A **VPC** with a subnet per zone | Ask for "private network" or "VLAN" |
| Provider firewall | **Firewalls** | **Cloud Firewalls** | **Security groups** | The provider panel, if any |
| Fixed public IP for the control server | Yes, by default | Yes, by default | Only with an **Elastic IP**. A normal one changes after a stop | Usually yes |
| Kernel of the Ubuntu 24.04 image | Usually 6.8 | Usually 6.8 | 7.0 at the time of writing. Change it in [4.3](#43-check-the-kernel-and-the-cpu) | Check `uname -r` |
| Trusted source for the fingerprint ([4.5](#45-write-down-the-servers-real-fingerprint)) | **Console** (the web terminal) | **Recovery Console** or **Droplet Console** | The **system log** (Get system log), or the **EC2 serial console** | The web terminal of the panel |
| Zones for three database servers | `fsn1`, `nbg1`, `hel1`, or different hosts with a placement group | Different hosts in one region | Three availability zones | Different hosts |

For the EC2 settings in one place, see [10. Test servers on AWS](#10-test-servers-on-aws).

### 2.5 Accounts and a domain

| What | Needed for | When |
|---|---|---|
| A name for the console that points at the control server | HTTPS for the console | Now. Your own domain, such as `dbpilot.example.com`, or for testing the free `<ip>.sslip.io` ([3.1](#31-point-your-domain-at-the-server)) |
| Cloudflare R2 or Amazon S3 | Backups | Before real use |
| Cloudflare DNS token (optional) | A `mongodb+srv://` name for the database | Later |
| SMTP email and a heartbeat service (optional) | Alerts | Later |

### 2.6 Network ports

Set these in your provider's firewall ([2.4](#24-what-differs-between-providers)):

| From | To | Port | Why |
|---|---|---|---|
| Your browser | Control server | TCP 443 | Console |
| Internet | Control server | TCP 80 | Needed by Let's Encrypt for the certificate |
| Your PC | Control server | TCP 22 | SSH. Allow only your own IP |
| Control server | Every database server | TCP 22 | SSH management, over the private network |
| Database servers | Each other | TCP 27017 | Replication, over the private network |
| Control server | Every database server | TCP 27017 | Health checks |
| Your application | Every database server | TCP 27017 | Database access. Only your application's addresses |
| Servers | Internet | TCP 443 | Packages and backups |

Never open 22 or 27017 of a database server to `0.0.0.0/0`. dbpilot manages the firewall **inside** each server too. A connection must be allowed by both.

Keep your provider's **web console** at hand. It is your way in if SSH or a firewall locks you out.

## 3. Install dbpilot on the control server

Log in with the control key: `ssh dbp-control` ([2.3](#23-ssh-from-your-computer)).

### 3.1 Point your domain at the server

At your DNS provider, create an `A` record for `dbpilot.example.com` with the control server's public IP. Then check that it worked.

**MAC**
```bash
dig +short dbpilot.example.com
```

It must print the control server's IP. If it prints nothing, wait a few minutes and try again.

**No domain, only testing?** Use `<ip-with-dashes>.sslip.io`, such as `203-0-113-10.sslip.io` for `203.0.113.10`. That public name always points at the IP inside it, and Let's Encrypt gives it a certificate. For real use, take your own domain.

On EC2, use an **Elastic IP** for the control server, so the address and the name keep working after a stop.

### 3.2 Open the ports

In your provider's firewall, allow **80** and **443** from anywhere, and **22** only from your own IP. Port 80 is needed by Let's Encrypt. If it is blocked, Caddy cannot get a certificate and the browser shows `ERR_SSL_PROTOCOL_ERROR`.

### 3.3 Run the installer

Pick a version from the [releases page](https://github.com/fahimahammed/db-pilot/releases). Use **0.1.3 or newer**: 0.1.2 has no program files and cannot start.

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
| The database key | `/var/lib/dbpilot/.ssh/dbpilot_db` (after [4.1](#41-give-dbpilot-the-database-key)) |
| Settings | `/etc/dbpilot/env` |
| Master key | `/etc/dbpilot/keys/master.key` (never keep it together with a database backup) |
| Log | `sudo journalctl --unit dbpilot.service` |

## 4. Prepare the database servers

Do 4.1 once. Do 4.2 to 4.6 on **every** database server. Log in to each with the database key: `ssh dbp-db1` ([2.3](#23-ssh-from-your-computer)).

### 4.1 Give dbpilot the database key

Copy the private database key from your computer to the control server, into dbpilot's own folder. It travels inside the SSH connection, and only the user `dbpilot` can read it.

**MAC**
```bash
ssh dbp-control "sudo -u dbpilot sh -c 'umask 077 && mkdir -p /var/lib/dbpilot/.ssh && cat > /var/lib/dbpilot/.ssh/dbpilot_db'" < ~/.ssh/dbpilot-db
ssh dbp-control "sudo -u dbpilot ssh-keygen -y -f /var/lib/dbpilot/.ssh/dbpilot_db"
cat ~/.ssh/dbpilot-db.pub
```

✅ **You should see** the same `ssh-ed25519 AAAA...` key twice (the comment at the end may differ).

Never paste the private key into a chat, a ticket or the browser. Keep your own copy safe, or delete it from your computer once every database server is added: you can still reach them through your provider's web console.

### 4.2 Create the management user

dbpilot logs in as its own user, `dbpilot`, not as `root` or `ubuntu`. Copy the **public** database key to the server first:

**MAC**
```bash
scp ~/.ssh/dbpilot-db.pub dbp-db1:/tmp/dbpilot-db.pub
```

**DB**
```bash
sudo adduser --disabled-password --gecos "" dbpilot
sudo install -d -m 700 -o dbpilot -g dbpilot /home/dbpilot/.ssh
sudo install -m 600 -o dbpilot -g dbpilot /tmp/dbpilot-db.pub /home/dbpilot/.ssh/authorized_keys
rm /tmp/dbpilot-db.pub
echo 'dbpilot ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/dbpilot-lab
sudo chmod 440 /etc/sudoers.d/dbpilot-lab
sudo visudo -c
```

✅ **You should see:** `/etc/sudoers: parsed OK`.

Keep the file name `dbpilot-lab`. When the database is ready, dbpilot removes it, and that user can then run only dbpilot's own helper. Keep your own login and your provider's web console as another way in.

### 4.3 Check the kernel and the CPU

**DB**
```bash
. /etc/os-release && echo "$PRETTY_NAME"      # Ubuntu 24.04
uname -rm                                      # kernel 6.8.x and x86_64
grep -c avx /proc/cpuinfo                      # more than 0
timedatectl show -p NTPSynchronized --value    # yes
df -hT /                                       # free space and filesystem
```

If `uname -r` shows 6.19 or newer, fix it **before** you go on. This removes the newer kernel, so use it only on a new, empty server.

On **AWS EC2** (kernel name ends in `-aws`):

**DB**
```bash
sudo apt update && sudo apt install -y linux-aws-lts-24.04
ls /boot/vmlinuz-6.8*                          # must list a 6.8 kernel before you continue
sudo apt purge linux-aws linux-image-aws linux-headers-aws
dpkg -l 'linux-image-*' | grep ^ii             # list the installed kernels
sudo apt purge <EACH_INSTALLED_IMAGE_NEWER_THAN_6.8>
sudo update-grub && sudo reboot
```

On **other providers** (kernel name ends in `-generic`), install the 6.8 kernel instead with `sudo apt install -y linux-generic`, check `ls /boot/vmlinuz-6.8*`, and remove the newer images in the same way. If your provider boots its own kernel, choose a 6.8 kernel in its panel.

Answer **No** if asked whether to abort removing the running kernel. Never remove the 6.8 kernel. After the reboot, `uname -r` must show `6.8.0-...`. More in [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb).

### 4.4 Check the private network

**CONTROL**
```bash
nc -zv -w 5 <DB_PRIVATE_IP> 22                 # succeeded
```

If it times out, attach the server to the private network and allow port 22 from the control server in the provider's firewall ([2.6](#26-network-ports)).

### 4.5 Write down the server's real fingerprint

Use your provider's **web console**, not SSH, so that the value can be trusted ([2.4](#24-what-differs-between-providers) says where it is).

**DB** (in the web console)
```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

On AWS EC2 you can read it from the system log instead (see [docs/08, step 4](./docs/08-aws-ec2-testing.md#step-4-get-the-trusted-fingerprints)). You compare it with what dbpilot shows in the next section.

### 4.6 Test the login

**CONTROL**
```bash
sudo -u dbpilot ssh -i /var/lib/dbpilot/.ssh/dbpilot_db dbpilot@<DB_PRIVATE_IP> 'sudo -n true && echo READY'
```

SSH asks whether to continue connecting and shows a fingerprint. Type `yes` only if it matches the one from 4.5.

✅ **You should see:** `READY`. If it times out, go back to 4.4. If you see `Permission denied (publickey)`, repeat step 4.2.

## 5. Add the servers to dbpilot

Use the **private** IP of each database server whenever you have one.

There are two ways. Both end with the same server in the console.

**With the database key from step 4.1 (recommended), on CONTROL.** The key stays a file on the control server, and dbpilot reads it from there:
```bash
sudo -u dbpilot dbpilot server add --name db1 --host <DB_PRIVATE_IP> --user dbpilot --key /var/lib/dbpilot/.ssh/dbpilot_db
sudo -u dbpilot dbpilot server check db1
```

The command prints the server's fingerprint and asks `Does this match your server? (yes/no)`. Type `yes` **only** if it matches the one from step 4.5. The key file must be readable by its owner only (`chmod 600`), or dbpilot refuses it.

**In the BROWSER.** Open **Servers** and choose **Add a server**. Enter a name (`db1`), the address, the user `dbpilot`, and choose the key file `~/.ssh/dbpilot-db` on your computer. The file picker reads a file **on your PC**, not on the control server. The key is sent to the control server and stored encrypted. dbpilot shows the fingerprint; accept it **only** if it matches the one from step 4.5.

Then run **Check** on the server (or `server check` as above). A check only reads from the server. Every blocking check must pass before you can create a database. Repeat for each database server.

For three servers, give each a **place** under **Servers**, such as `hetzner fsn1`, `digitalocean fra1 host 2` or `aws ap-southeast-1a`. dbpilot asks you to confirm when two servers of one database share a place, and refuses one machine twice.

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

Type its name to confirm. MongoDB stops and the firewall closes. The data files stay in `/var/lib/mongodb`, and the server cannot hold another database until you reset it: open **Servers**, choose **Reset** on that server and type its name. A reset removes the old data and the MongoDB programs for good (backups in the bucket stay), and dbpilot refuses it unless it stopped MongoDB on that server itself. Afterwards give the login user full sudo again (step 4.3) like on a new server. With backups, dbpilot offers a last backup. Backups of a deleted database stay in the bucket. Delete the bucket yourself when you no longer need them.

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

Under **Backups**, save a storage for **This controller** (you need a recovery key first). dbpilot then saves its own database every hour and after every operation, encrypted. Keep offline, with the recovery key: the address, bucket and keys of this storage. SSH keys that are only files on the control server are not in the copy, so keep the database key (`~/.ssh/dbpilot-db`, the same as `/var/lib/dbpilot/.ssh/dbpilot_db`) somewhere safe too.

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
| Remove dbpilot (asks first) | `sudo dbpilot-uninstall`, see [Remove dbpilot](#remove-dbpilot-from-the-control-server) |
| Lost password, authenticator or backup codes | `sudo -u dbpilot dbpilot user reset <email>` (prints an invite code) |
| Lost `master.key` | `sudo -u dbpilot dbpilot key recover` (asks for the recovery key) |
| Lost control server | `dbpilot controller restore` on a new one, see [runbook R5](./docs/07-operations-runbook.md#r5-the-control-server-is-lost) |

### Remove dbpilot from the control server

> ⚠️ **Warning: this cannot be undone.** It deletes dbpilot's database (users, servers, settings, audit log), the master key, and SSH keys kept as files on the control server. MongoDB keeps running on your database servers, but **nothing manages it any more**: no failover help, alerts, updates or new backups. To move dbpilot to another server instead, follow [runbook R5](./docs/07-operations-runbook.md#r5-the-control-server-is-lost).

**CONTROL**
```bash
sudo dbpilot-uninstall
```

It shows what will be deleted and what stays, then asks you to type `uninstall dbpilot`. Anything else stops it, and nothing changes.

| Option | Effect |
|---|---|
| (none) | Removes the program, its services, `/var/lib/dbpilot`, `/var/lib/dbpilot-update`, `/etc/dbpilot` and the `dbpilot` system user |
| `--keep-data` | Removes only the program and its services. The database, settings and master key stay |

What stays in every case:

- **MongoDB on the database servers,** with its data, users and firewall. To end dbpilot's access, remove `/home/dbpilot/.ssh/authorized_keys` on each database server.
- **Backups in your bucket.** Delete the bucket yourself when you no longer need them.
- **Caddy.** dbpilot's Caddyfile is removed, and the one from before dbpilot is put back if there was one.

The installer refuses to run again while `/opt/dbpilot/current` or `/var/lib/dbpilot/dbpilot.db` exist, so after `--keep-data` it cannot install over the kept data.

**Installed with a release older than the one that added `dbpilot-uninstall`?** If that command is not found, remove dbpilot by hand. Stop first if anything on the server is still needed.

**CONTROL**
```bash
sudo systemctl disable --now dbpilot.service dbpilot-update.path
sudo rm -f /etc/systemd/system/dbpilot.service /etc/systemd/system/dbpilot-update.path /etc/systemd/system/dbpilot-update.service /usr/local/bin/dbpilot /usr/local/sbin/dbpilot-update
sudo systemctl daemon-reload
sudo rm -rf /opt/dbpilot /var/lib/dbpilot /var/lib/dbpilot-update /etc/dbpilot
```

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
| `Permission denied (publickey)` adding a server | Wrong user, key or file permissions | Repeat step 4.2 and the test in 4.6 |
| `sudo: a password is required` | Missing sudoers file | Repeat step 4.2 |
| Fingerprint does not match | Server was reinstalled, or the connection is intercepted | Stop. Compare again using the provider's web console |
| Connection to a database server times out | Provider firewall, or no private network | Step 4.4: attach the server to the private network, and allow port 22 from the control server |
| `Permission denied (publickey)` from `ssh dbp-db1` | Wrong key, or `ssh -i ... -J ...` | Use the `~/.ssh/config` from [2.3](#23-ssh-from-your-computer): `dbp-control` with the control key, `dbp-db1` with the database key |
| Kernel is 6.19 or newer | Updates installed a newer kernel | [Step 4.3](#43-check-the-kernel-and-the-cpu) |
| AVX check prints 0 | The plan hides CPU features | Choose another plan or provider |
| Creation fails with `ufw firewall is active` | Two firewalls would conflict | `sudo ufw disable` on that server, then press **Continue** |
| An application times out | Its address is not allowed | Allow it on the database page **and** in the provider's firewall |
| Bucket lock warning | The API token cannot change bucket locks | Check the token, then set up backups again |
| `Operation timed out` on SSH to a cloud server | Your own IP changed and the firewall allows only the old one | Update the allowed IP in the provider's firewall |

## 10. Test servers on AWS

An EC2 instance is used like any other VPS. Follow sections 2 to 5 and use these settings:

| Setting | Value |
|---|---|
| Image | Ubuntu Server 24.04 LTS, `x86_64` (not Graviton or ARM) |
| Size | Control: `t3.medium`. Database (testing): `t3.medium`. Database (production): `m6i.xlarge` or larger, with a separate EBS volume formatted XFS |
| Login user | `ubuntu` (use it as `<LOGIN_USER>` in [2.3](#23-ssh-from-your-computer)) |
| Key pairs | Import `dbpilot-control` and `dbpilot-db` ([2.2](#22-the-two-ssh-keys)). Use the first for the control server, the second for the database servers |
| Network | One VPC. Put the three database servers in three availability zones |
| Public IP | Give the control server an **Elastic IP**, so its address survives a stop |
| Security groups | Control: 80 and 443 from anywhere, 22 from your IP. Database: 22 and 27017 from the control server's group, 27017 from the database group itself, and from your application's addresses |
| Kernel | The 24.04 image can ship kernel 7.0, which can crash MongoDB. Switch to 6.8 on each **database** server ([4.3](#43-check-the-kernel-and-the-cpu)) |
| Fingerprint | Read it from **Get system log** or the EC2 serial console ([4.5](#45-write-down-the-servers-real-fingerprint)) |

Servers cost money while they run. Terminate test instances and release unused Elastic IPs when you finish. Background and a full walk-through: [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md).

## 11. Run from source

For development, for running the tests, or for trying the console on your own computer. This is **not** how to install dbpilot on a server: use [section 3](#3-install-dbpilot-on-the-control-server) for that, because only a release is signed and checked.

### 11.1 What you need

| Tool | Version | Check | Notes |
|---|---|---|---|
| macOS or Linux, `x86_64` or `arm64` | | `uname -sm` | On Windows, use WSL 2 with Ubuntu 24.04 |
| Git | any | `git --version` | |
| Node.js | 26 (the exact version is in `.node-version`) | `node --version` | With [nvm](https://github.com/nvm-sh/nvm): `nvm install` in the project folder reads `.node-version` |
| pnpm | 12 (the exact version is `packageManager` in `package.json`) | `pnpm --version` | Without pnpm, put `npx --yes pnpm@12.18.0` in place of `pnpm` in every command below. Nothing is installed globally then |
| `curl`, `tar`, `xz` | any | | Used to download Go and the test browser |
| OpenSSL 3 | 3.x, not LibreSSL | `openssl version` | Only for the installer tests. Without it those tests are skipped. On macOS: `brew install openssl@3` |

You do **not** need Go, Docker, MongoDB or a browser for the tests. The first `pnpm build` or `pnpm test` downloads Go into `.tools/` and checks its checksum. `pnpm browser:install` puts the test browser in `.browsers/`. Both folders stay inside the project and are ignored by git.

### 11.2 Get the code and build it

**MAC**
```bash
git clone https://github.com/fahimahammed/db-pilot.git && cd db-pilot
nvm install                          # only if you use nvm: installs and selects Node.js 26
pnpm install --frozen-lockfile       # exactly the locked dependencies
pnpm build                           # web console into apps/web/dist, helper into helper/dist
```

✅ **You should see** `Built helper/dist/dbpilot-helper-linux-amd64` and `...-linux-arm64` at the end. The first build takes longer because it downloads Go.

### 11.3 Start the console

**MAC**
```bash
pnpm start
```

✅ **You should see** `dbpilot is running at http://127.0.0.1:3000` and, on the first start, `Setup code: ...`. Open <http://127.0.0.1:3000/>, enter the code, and continue as in [step 3.4](#34-create-the-first-owner). Stop it with `Ctrl+C`.

- Data and the master key are in `~/.dbpilot/`. Delete that folder to start from zero, with a new setup code.
- Only `localhost` and `127.0.0.1` are accepted as addresses until `DBPILOT_PUBLIC_URL` is set. To open a console that runs on a server, use a tunnel: `ssh -L 3000:127.0.0.1:3000 <user>@<SERVER_IP>`, then open <http://127.0.0.1:3000/> on your PC.
- To change the web console with live reload, keep `pnpm start` running and run `pnpm --filter @dbpilot/web dev` in a second terminal. Open the address that Vite prints (<http://localhost:5173/>). It sends `/api` to port 3000.
- The CLI uses the same data: `pnpm dbpilot server list`, `pnpm dbpilot --help`.

Settings, all optional, as environment variables:

| Variable | Default | Use |
|---|---|---|
| `DBPILOT_DATA_DIR` | `~/.dbpilot` | The SQLite database and the `imports` folder |
| `DBPILOT_MASTER_KEY_FILE` | `<DATA_DIR>/master.key` | Key that encrypts stored secrets |
| `DBPILOT_PORT` | `3000` | Port on `127.0.0.1` |
| `DBPILOT_PUBLIC_URL` | none | The `https://` address of a proxy in front of dbpilot. Set by the installer |
| `DBPILOT_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `DBPILOT_RELEASES` | GitHub releases | Where `install.sh` and `dbpilot-update` download releases |

### 11.4 Run the checks

The same checks as CI, all on your computer:

**MAC**
```bash
pnpm typecheck                       # TypeScript, also of the web console
pnpm test                            # unit tests, then go vet and the helper's Go tests
pnpm browser:install                 # once: Chromium for the browser tests, into .browsers/
pnpm test:e2e                        # builds, then runs the browser tests
```

Run one test file with `pnpm exec vitest run <path>`. The browser tests talk to simulated servers, so no real servers are needed. For tests on real servers, see [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md) and [section 10](#10-test-servers-on-aws).

### 11.5 Project layout

| Folder | What |
|---|---|
| `apps/api` | The controller: HTTP API, sign-in, and the worker that runs operations |
| `apps/web` | The web console (React) |
| `apps/cli` | The `dbpilot` command and the root updater `dbpilot-update` |
| `packages/core` | Shared rules: operations, roles, preflight checks, release signatures |
| `packages/store` | SQLite storage, migrations and encryption of secrets |
| `packages/ssh` | SSH with host key checks |
| `packages/cluster` | Creating and running databases: steps, monitor, alerts, DNS |
| `packages/backup` | S3 and R2 storage, backup locks and restore windows |
| `helper` | The Go helper, the only way dbpilot gets root on a database server |
| `scripts` | Installer, uninstaller, release build, systemd units |

To publish a release, see [docs/09-github-release.md](./docs/09-github-release.md).

## 12. More documentation

| Page | Use |
|---|---|
| [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md) | Test servers on AWS EC2 (parts that used the removed `make` lab are out of date) |
| [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md) | Tests to run by hand on real servers |
| [docs/06-production-deployment.md](./docs/06-production-deployment.md) | Going to production |
| [docs/07-operations-runbook.md](./docs/07-operations-runbook.md) | Failures, restores and recovery |
| [docs/09-github-release.md](./docs/09-github-release.md) | Publish a new dbpilot release |
| [dbpilot.md](./dbpilot.md) | Requirements, decisions and architecture |
