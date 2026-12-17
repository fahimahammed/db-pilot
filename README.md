# dbpilot

Self-hosted MongoDB hosting and management. You run dbpilot on one **control server**. From its web console you create and manage MongoDB on your own servers: one node or a three-node replica set with automatic failover, TLS, firewall rules, users, backups with point-in-time restore, email alerts, and rolling updates.

> **Status.** Phases 0 to 4 are built and tested against simulated servers. They have **not** been proven on real servers yet, and the installer has not run on a real VPS. Use throwaway servers and fake data until you have passed the checks in [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md).

## How it fits together

```
Your PC (browser)  --HTTPS-->  Control server (dbpilot)  --SSH-->  Database servers (MongoDB)
                                                                          |
                                                                          +-- backups --> S3 or Cloudflare R2
```

- **Control server.** A separate Ubuntu VPS that runs dbpilot. Never install it on a database server.
- **Database servers.** One or three Ubuntu VPS servers. dbpilot installs and manages MongoDB (Percona Server for MongoDB) on them over SSH.
- **MongoDB keeps running** if the control server is off. Failover and backups do not depend on it.

## What you need

| | Requirement |
|---|---|
| Control server | Ubuntu 24.04, x86_64, 2 vCPU, 4 GB memory, 40 GB disk, root access |
| Domain | A name such as `dbpilot.example.com` whose DNS points to the control server |
| Control server ports | 80 and 443 open (80 is needed for the HTTPS certificate). Allow 22 only from your own IP |
| Database servers | Ubuntu 24.04, x86_64, kernel 6.8, 2 vCPU and 4 GB memory or more, reachable from the control server over SSH. Production: XFS data disk |
| Backup storage | A bucket on Cloudflare R2 or Amazon S3 for each database (optional to start, needed before real use) |

More detail: [docs/01-prerequisites.md](./docs/01-prerequisites.md). On AWS EC2, read [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md) first: it covers security groups and a kernel fix.

## Install dbpilot on the control server

### 1. Point your domain at the server

Create an `A` record for `dbpilot.example.com` with the control server's public IP. Wait until `dig +short dbpilot.example.com` shows it.

### 2. Run the installer

Log in to the control server and run, with the version number of a release from the [releases page](https://github.com/fahimahammed/db-pilot/releases):

```bash
v=1.0.0
curl -fLO "https://github.com/fahimahammed/db-pilot/releases/download/v$v/install.sh"
sudo sh install.sh --domain dbpilot.example.com "$v"
```

Before it changes anything, the installer checks that the release is signed with the dbpilot release key and that every file matches the signed list. It then:

- installs Caddy, which serves the console over HTTPS with an automatic certificate,
- creates a `dbpilot` system user,
- installs dbpilot and its own Node.js in `/opt/dbpilot`,
- starts the services `dbpilot` and `dbpilot-update.path`.

It refuses to run on another system, on a server where dbpilot is already installed, or on a server whose Caddy already serves other sites. When it finishes it prints a **setup code**.

### 3. Create the first owner

1. Open `https://dbpilot.example.com/`.
2. Enter the setup code, your email and a password. The code works once.
3. Scan the QR code with an authenticator app and store the 10 backup codes. They are shown once.
4. Create a **recovery key** when the console asks, and keep it offline. Without it, a lost `/etc/dbpilot/keys/master.key` makes the stored secrets unreadable.

Everyone needs two-factor sign-in. Invite other people under **Users**; dbpilot gives you an invite code to send them yourself.

## Add a database server

Do this on each server that will run MongoDB.

**1. Make an SSH key** on the control server, as the `dbpilot` user:

```bash
sudo -u dbpilot ssh-keygen -t ed25519 -f /var/lib/dbpilot/dbpilot_lab -C dbpilot-lab -N ""
sudo cat /var/lib/dbpilot/dbpilot_lab.pub
```

**2. Create a management user** on the database server and paste that public key:

```bash
sudo adduser --disabled-password --gecos "" dbpilot
sudo install -d -m 700 -o dbpilot -g dbpilot /home/dbpilot/.ssh
sudo nano /home/dbpilot/.ssh/authorized_keys      # paste the public key
sudo chown dbpilot:dbpilot /home/dbpilot/.ssh/authorized_keys
sudo chmod 600 /home/dbpilot/.ssh/authorized_keys
echo 'dbpilot ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/dbpilot-lab
sudo chmod 440 /etc/sudoers.d/dbpilot-lab
sudo visudo -c
```

Keep the file name `dbpilot-lab`. When the database is ready, dbpilot removes it, and that user can then run only dbpilot's own helper. Keep your provider's web console as another way in.

**3. Write down the server's real fingerprint** using your provider's web console, not SSH:

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

**4. Add the server** from the control server:

```bash
sudo -u dbpilot dbpilot server add --name db1 --host <DB_PRIVATE_IP> --user dbpilot --key /var/lib/dbpilot/dbpilot_lab
sudo -u dbpilot dbpilot server check db1
```

dbpilot shows the server's fingerprint. Accept it **only** if it matches the one from step 3. The server then appears in the console under **Servers**. You can also add one in the console and paste a key there; dbpilot stores it encrypted.

Every blocking check must pass before you can create a database.

## Create and use a database

1. Open **Databases** and choose **Create database**. Enter a name and the server's IPv4 address (`ip -4 addr` shows it). Read what will change, then confirm. The operation page shows each step and takes some minutes. You can close the page.
2. If a step fails, read the reason, solve it, and press **Continue**. dbpilot checks every step again and repeats only what is missing.
3. Run **Test the firewall** once before real use. It locks everyone out for about a minute to prove the server returns on its own.
4. Add a database user. The full connection address with its password is shown **once**. Store it.
5. Under **Who can connect**, allow the address of your application. Until then nobody can connect. Allow the same address in your provider's firewall.
6. Download the CA file and connect:

```bash
mongosh "<the address you stored>" --tlsCAFile ./mydb-ca.pem
```

To grow from one node to three, add two more servers and use **Add servers** on the database page. dbpilot adds both without votes, waits until they catch up, and then gives them votes one at a time.

## Backups

Each database needs its own bucket and key, and a backup only counts after it has been restored.

1. In Cloudflare R2 (or S3) create a bucket used for nothing else.
2. Create an access key with read and write on that bucket only. For R2, also create an API token with **Workers R2 Storage: Edit**. It stays encrypted on the control server and locks your backups.
3. Open the database, choose **Backups**, and enter the endpoint, bucket and keys. R2's endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` and its region is `auto`.
4. dbpilot takes a daily base backup and saves the oplog every minute, so you can restore to any second inside the shown window.

Restore always goes to a **new** server or cluster, and the time is in UTC. Steps: [docs/07-operations-runbook.md](./docs/07-operations-runbook.md). Also press **Save now** under **Backups** for the controller's own backup, so a lost control server can be rebuilt.

## Alerts, logs and updates

- **Alerts.** Under **Alerts**, add an SMTP server for email and, optionally, a heartbeat URL that an outside monitor watches, so you know when the control server itself stops.
- **Logs.** Under **Logs**, read a server's MongoDB or backup log on demand. Passwords and keys are removed.
- **Update a database.** Open the database and choose **Updates**. dbpilot updates secondaries one at a time, steps the primary down, then updates it. Expect one short pause in writes. With fewer than three voting nodes it asks you to accept downtime.
- **Update dbpilot.** Use **Users** in the console, or run `sudo dbpilot-update 1.1.0` on the control server. Every release is checked against its signature first. If the new version does not start, dbpilot goes back to the old one and restores the database copy it made.

## Everyday commands

Run on the control server.

| Task | Command |
|---|---|
| Run a CLI command | `sudo -u dbpilot dbpilot <command>` |
| Read the log | `journalctl --unit dbpilot.service` |
| Restart | `sudo systemctl restart dbpilot` |
| Update dbpilot | `sudo dbpilot-update <version>` |
| Lost password, authenticator or backup codes | `sudo -u dbpilot dbpilot user reset <email>` (prints an invite code) |
| Lost `master.key` | `sudo -u dbpilot dbpilot key recover` (asks for the recovery key) |
| Lost control server | `dbpilot controller restore` on a new one. See [runbook R5](./docs/07-operations-runbook.md#r5-the-control-server-is-lost) |

Where things are: program in `/opt/dbpilot`, data in `/var/lib/dbpilot`, settings in `/etc/dbpilot/env`, the key in `/etc/dbpilot/keys/master.key`. Never keep `master.key` together with a backup of the database.

## Run from source (development)

Needs Node.js 26 and pnpm 12. Nothing is installed globally; tools stay in the project folder.

```bash
git clone https://github.com/fahimahammed/db-pilot.git && cd db-pilot
pnpm install --frozen-lockfile
pnpm build
pnpm start          # console on http://127.0.0.1:3000, setup code printed once
```

On a server, open the console through a tunnel: `ssh -L 3000:127.0.0.1:3000 dbpilot@<CONTROL_VPS_IP>`.

Checks: `pnpm typecheck`, `pnpm test`, `pnpm test:e2e`.

## Security notes

- Open ports 80 and 443 on the control server, and 22 only for your own IP.
- Compare every server's fingerprint with your provider's console before you accept it.
- Store the recovery key and the 10 backup codes offline.
- dbpilot never forces a replica set and never takes a majority-losing step on its own. If two of three servers are lost for good, it explains the choice and waits for you.

## Documentation

| Page | Use |
|---|---|
| [docs/01-prerequisites.md](./docs/01-prerequisites.md) | Servers, sizes, accounts |
| [docs/04-setup-guide.md](./docs/04-setup-guide.md) | Full setup, step by step |
| [docs/05-human-testing-guide.md](./docs/05-human-testing-guide.md) | Tests to run on real servers |
| [docs/06-production-deployment.md](./docs/06-production-deployment.md) | Going to production |
| [docs/07-operations-runbook.md](./docs/07-operations-runbook.md) | Failures, restores, recovery |
| [docs/08-aws-ec2-testing.md](./docs/08-aws-ec2-testing.md) | Testing on AWS EC2 |
| [docs/09-github-release.md](./docs/09-github-release.md) | Publish a new dbpilot release |
| [dbpilot.md](./dbpilot.md) | Requirements and decisions |
