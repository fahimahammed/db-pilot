# 4. Setup guide

Prepare the control VPS and the database servers, then run dbpilot. Check the [prerequisites](./01-prerequisites.md) first.

| Section | Status |
|---|---|
| A. Prepare the control VPS | Usable today |
| B. Prepare the database servers | Usable today |
| C. Prepare R2 storage | Usable today |
| D. Run dbpilot on the control VPS | From source, or from a signed release with the installer. The installer was not tried on a real VPS yet |
| E. Create your first database | One node works, not yet tried on a real VPS. Three nodes are *target*, Phase 3 |

> **On AWS EC2?** Do [Testing on AWS EC2](./08-aws-ec2-testing.md) first. It covers servers, security groups and an important kernel fix.

## A. Prepare the control VPS

Use a separate Ubuntu 24.04 VPS on the same private network as the database servers.

**1. Limit access** in your provider's firewall. Allow port 22, and later 443, only from your own IP or VPN.

**2. Create a user.** Log in as `root` or the provider's default user:

```bash
sudo adduser --disabled-password --gecos "" dbpilot
sudo install -d -m 700 -o dbpilot -g dbpilot /home/dbpilot/.ssh
sudo nano /home/dbpilot/.ssh/authorized_keys     # paste your PC's public key
sudo chown dbpilot:dbpilot /home/dbpilot/.ssh/authorized_keys
sudo chmod 600 /home/dbpilot/.ssh/authorized_keys
```

This user needs no `sudo` on the control VPS.

**3. Install the tools:**

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates unattended-upgrades
curl -fsSL https://deb.nodesource.com/setup_26.x -o nodesource_setup.sh
less nodesource_setup.sh                          # read it before running
sudo bash nodesource_setup.sh
sudo apt install -y nodejs
sudo npm install -g pnpm@12
node -v && pnpm -v                                # v26.x and 12.x
```

**4. Test the login from your PC**, in a new terminal:

```bash
ssh dbpilot@<CONTROL_VPS_IP>
```

**5. Turn off SSH password login** once key login works:

```bash
echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/00-dbpilot.conf
sudo sshd -t && sudo systemctl reload ssh
```

Keep your first terminal open until a new login succeeds.

## B. Prepare the database servers

Repeat for every database server. Examples use `db1`, `db2` and `db3`.

**1. Create an SSH key for dbpilot.** Log in to the control VPS as `dbpilot` and run:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/dbpilot_lab -C dbpilot-lab
```

Keep this private key on the control VPS. Use a separate key for each cluster. For automatic work, dbpilot needs a key it can read without asking you, so leave the passphrase empty in the lab and protect the file.

**2. Create a management user** on the VPS. Log in as `root` or your provider's default user:

```bash
sudo adduser --disabled-password --gecos "" dbpilot
sudo install -d -m 700 -o dbpilot -g dbpilot /home/dbpilot/.ssh
sudo nano /home/dbpilot/.ssh/authorized_keys     # paste dbpilot_lab.pub
sudo chown dbpilot:dbpilot /home/dbpilot/.ssh/authorized_keys
sudo chmod 600 /home/dbpilot/.ssh/authorized_keys
echo 'dbpilot ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/dbpilot-lab
sudo chmod 440 /etc/sudoers.d/dbpilot-lab
sudo visudo -c
```

> Keep the file name `dbpilot-lab`. When the database is ready, dbpilot removes this file, and the user can then run only dbpilot's own helper. Keep another way in, such as your provider's web console: the firewall then allows SSH only from the control VPS.

**3. Test the login from the control VPS** before closing the old terminal:

```bash
ssh -i ~/.ssh/dbpilot_lab dbpilot@<DB_PRIVATE_IP> 'sudo -n true && echo READY'
```

**4. Write down the server's real fingerprint.** Use your provider's web console, not SSH, so that the value can be trusted:

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

You will compare this with what dbpilot shows you.

**5. Check the server:**

```bash
. /etc/os-release && echo "$PRETTY_NAME"     # Ubuntu 24.04
uname -rm                                     # kernel 6.8.x and x86_64
grep -c avx /proc/cpuinfo                     # more than 0
timedatectl show -p NTPSynchronized --value   # yes
df -hT /                                      # free space and filesystem
ip -4 addr                                    # note the private IP
```

**6. Check the private network.** From `db1`:

```bash
ping -c 3 <DB2_PRIVATE_IP>
```

## C. Prepare R2 storage

Each database needs its own bucket and key, because the key is also on its server. The controller needs another bucket and key.

1. In Cloudflare, create a bucket such as `dbpilot-lab`. Use it for nothing else.
2. Create an R2 API token with **Object Read & Write** on that bucket only. It gives an access key ID and a secret access key.
3. Create a Cloudflare API token with the account permission **Workers R2 Storage: Edit**. dbpilot locks the backups with it. It stays on the control server, encrypted, and never reaches a database server.
4. Save these in your password manager: account ID, access key ID, secret access key and API token.
5. The endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, and the region is `auto`.

**Amazon S3** also works. Make the bucket with Object Lock turned on, and a default retention in compliance mode of at least as many days as you keep backups. Use an access key that can read, write, list and delete objects in this bucket, and can read its Object Lock settings. The endpoint is `https://s3.<REGION>.amazonaws.com`. dbpilot shows a warning when the lock is missing.

## D. Run dbpilot on the control VPS

### While building: run from source

*Works now. Tested with simulated servers, not yet on a real VPS.*

You write code on your PC and push it to Git. The control VPS pulls and runs it. If the repository is private, give the VPS a **read-only** deploy key.

On the control VPS, as `dbpilot`:

```bash
git clone <your-repository-url> ~/dbpilot && cd ~/dbpilot
pnpm install --frozen-lockfile
pnpm test
pnpm dbpilot server add --name db1 --host <DB_PRIVATE_IP> --user dbpilot --key ~/.ssh/dbpilot_lab
pnpm dbpilot server check db1
```

dbpilot shows the server's fingerprint and asks you to confirm it. Accept it **only** if it matches the value from step B4.

To update after pushing new code:

```bash
cd ~/dbpilot && git pull --ff-only && pnpm install --frozen-lockfile && pnpm test && pnpm build
```

State is stored in `~/.dbpilot` on the control VPS. Change this with `DBPILOT_DATA_DIR`. Keep it on the VPS's own disk, never on network storage.

### Start the controller

*Works now. Tested on a Mac, not yet on a real VPS.*

```bash
pnpm build    # the web console and the server helper. Repeat after every update of the code
pnpm start
```

The first build downloads the Go compiler into `.tools/` in the project folder and checks its checksum. Nothing is installed on the system.

The first start prints a **setup code**. Only someone who can read it can create the first owner, so do not share it. The console and the API listen on `127.0.0.1:3000` only. Only one controller can run at a time. After a crash, wait 30 seconds before you start it again.

| Setting | Default | Use |
|---|---|---|
| `DBPILOT_DATA_DIR` | `~/.dbpilot` | Folder for the database |
| `DBPILOT_MASTER_KEY_FILE` | `master.key` in that folder | Key that decrypts stored secrets. Never keep it together with a database backup |
| `DBPILOT_PORT` | `3000` | Port on `127.0.0.1` |
| `DBPILOT_PUBLIC_URL` | empty | Your `https://` address, only when a proxy on this computer provides HTTPS. dbpilot then accepts that name, believes the visitor address the proxy reports, and needs HTTPS for cookies |
| `DBPILOT_LOG_LEVEL` | `info` | `warn` gives fewer lines |

Everyone needs 2FA. Help for lockouts, on the control VPS:

| Problem | Command |
|---|---|
| Lost password, authenticator or backup codes | `pnpm dbpilot user reset <email>` prints an invite code |
| Lost `master.key` | `pnpm dbpilot key recover` asks for the recovery key |
| Lost control server | `pnpm dbpilot controller restore` on a new one. See [R5](./07-operations-runbook.md#r5-the-control-server-is-lost) |

**Keep the recovery key offline.** You create it in the console, under **Users**. If `master.key` is lost and there is no recovery key, dbpilot does not start and its stored secrets cannot be read by anyone. The only way on is an empty data folder, where you add every server again. Your MongoDB servers are not affected.

Sign-in attempts are limited for each address. Everyone who comes through an SSH tunnel counts as one address, so 20 wrong attempts make all of them wait up to 15 minutes.

### Open the console from your PC

Until Phase 4 adds HTTPS, the console listens only on the VPS itself. Reach it through an SSH tunnel:

```bash
ssh -L 3000:127.0.0.1:3000 dbpilot@<CONTROL_VPS_IP>
```

Then open `http://localhost:3000` on your PC. Keep the terminal open while you use the console.

1. **First time:** enter the setup code, your email and a password. Scan the QR code with an authenticator app, then store the 10 backup codes. They are shown once.
2. **Create a recovery key** when the console reminds you, and store it offline.
3. **Add a server.** Compare the fingerprint with the one from your provider's console before you continue. Which way to use depends on where the private SSH key is:
   - The key from section B is on the control VPS and should stay there. Add the server with `pnpm dbpilot server add` as shown above. It then appears in the console.
   - A key that is on your PC can be chosen or pasted in the console. dbpilot stores it encrypted.
4. **Check it.** A check only reads from the server.
5. **Invite others** under **Users**. Send the invite code to them yourself, because dbpilot sends no email.

If port 3000 is in use on your PC, use `ssh -L 3001:127.0.0.1:3000 ...` and open `http://localhost:3001`.

### Signed release

On a fresh Ubuntu 24.04 x86_64 control VPS, with a domain such as `dbpilot.example.com` that points to it and ports 80 and 443 open:

```bash
v=1.0.0
curl -fLO "https://github.com/fahimahammed/db-pilot/releases/download/v$v/install.sh"
sudo sh install.sh --domain dbpilot.example.com "$v"
```

The installer checks the signature of the release and every file in it before it changes anything. It installs Caddy, a `dbpilot` user, the release with its own Node.js in `/opt/dbpilot`, and the services `dbpilot` and `dbpilot-update.path`. It prints a setup code. Open `https://dbpilot.example.com/` and enter it.

It refuses another Ubuntu, a server where dbpilot is already installed, and a Caddyfile with sites of its own. It never touches `/var/lib/dbpilot` of an earlier installation.

| Task | Command |
|---|---|
| Run a CLI command | `sudo -u dbpilot dbpilot <command>` |
| Update | `sudo dbpilot-update 1.1.0`, or **Users** in the console |
| Read its log | `journalctl --unit dbpilot.service` |

More in [Production deployment](./06-production-deployment.md).

### Move to a new control VPS

Never run both at once.

1. Stop dbpilot on the old VPS and wait for running operations to finish.
2. Follow [R5 of the runbook](./07-operations-runbook.md#r5-the-control-server-is-lost) on the new VPS. Press **Save now** under **Backups** before you stop the old one.
3. Check that all servers show as healthy.
4. Delete the old VPS.

## E. Create your first database

*One and three servers work now, but were tested with simulated servers only. Use throwaway servers and fake data.*

1. Add the server under **Servers** and check it. Every blocking check must pass.
2. Open **Databases** and choose **Create database**. Enter a name and the server's own IPv4 address, which `ip -4 addr` shows on the server. If applications use another public address, as on AWS EC2, enter that too.
3. Read what changes on the server, then create it. The operation page shows every step. The installation takes some minutes. You can close the page.
4. If a step fails, read the reason, solve it, and press **Continue**. dbpilot checks every step again and repeats only what is missing.
5. Run **Test the firewall** once before real use. It locks everyone out for about a minute, and proves that the server returns alone.
6. Add a database user. The complete address with its password is shown **once**, so store it.
7. Under **Who can connect**, allow the address of your application. Until then nobody can connect. Allow the same address in your provider's firewall.
8. Download the CA file and connect:

```bash
mongosh "<the address that you stored>" --tlsCAFile ./shop-ca.pem
```

### Three servers

Only three servers are highly available. When one stops, another one becomes primary within some seconds. Applications see a short pause in writes, and writes that they sent with `w: "majority"` are never lost. Two servers are **not** highly available: when either one stops, writes stop.

1. Give every server a **place** under **Servers**, such as `hetzner fsn1-dc14` or `aws eu-central-1a`. dbpilot asks you to confirm when two servers of a database share a place or a public address, and refuses one machine twice.
2. The servers must reach each other on port 27017 over their own addresses. On AWS EC2, allow port 27017 from `sg-db` in the security group. The check before creation says which server cannot reach which.
3. Choose **Three servers, highly available** when you create the database, or open an existing one and use **Add servers**. A new server copies all data while the database keeps working, and votes only when it has all of it. With much data this takes hours.
4. The database page lists the servers with their state, delay and vote, and every change of the primary.

Applications get an address with all servers. Without a DNS name and with public addresses that differ from the servers' own ones, as on AWS EC2, that address works only inside the private network. Use a DNS name for applications elsewhere: dbpilot then also keeps `primary.<name>.db.<zone>` pointing to the current primary, for tools that can use only one address.

**Switch the primary** before work on the primary's server. Nothing restarts.

**Replace** a server that is broken or that you want to move. The new one gets its vote before the old one loses its own. If the old server is destroyed, tick that box, and delete it at your provider first: a server that comes back later must never find its old place open.

**Remove** a server only when you want fewer. Two remaining servers are not highly available.

When two of three servers stop, writes stop. Follow [R2](./07-operations-runbook.md#r2-two-nodes-are-down).

### Use a name in place of an IP address

1. In Cloudflare, create an API token with **Zone: Read** and **DNS: Edit** for one zone only.
2. Save the zone and the token under **DNS**. The token is stored encrypted.
3. Open the database and choose **Use a DNS name**. dbpilot makes a new certificate, publishes the records and renames the member.
4. Use the new `mongodb+srv://` address from the database page, with the same users and passwords.

dbpilot changes only records that it created itself.

### Import existing data

1. Make a dump: `mongodump --uri "<old address>" --db <database> --archive=old.archive.gz --gzip`
2. Copy it to the `imports` folder on the control VPS: `scp old.archive.gz dbpilot@<CONTROL_VPS_IP>:.dbpilot/imports/`
3. On the database page, choose the file, the database in it, and the name of a new, empty database.
4. Delete the file from the folder afterwards. dbpilot does not delete it, and it holds your data unencrypted.

Users and passwords are not imported. Stop writes to the old database before the dump, because later changes are not copied.

### Set up backups

1. Prepare a bucket as in section C.
2. Open the database and choose **Set up backups**. dbpilot writes, reads, lists and deletes a test file before it saves anything.
3. The operation installs Percona Backup for MongoDB, locks the bucket and makes the first backup.
4. Open **Backups** and the database. **What can be restored** shows the real window, read from the storage. A gap is shown there too.

A base backup runs every day at the chosen time in UTC, and every change is saved about each minute. The default is 7 days. **Back up now** makes one more, with a label. A kept backup stays after the retention, but only the moment of that backup can then be restored.

A database that was created before Phase 2 has an older helper on its server. The operation then says so and stops. Give the `dbpilot` user full `sudo` again as in step B2, using the provider's web console, and press **Continue**. dbpilot takes it away again.

### Restore

A restore always makes a **new** database on an unused server. Nothing happens to the old one, and it does not have to exist any more.

1. Add and check a free server. Its disk needs about 1.3 times the size of the data.
2. Under **Backups**, open the database. Choose a second in **UTC**, or one base backup.
3. Choose the new name and server, and press **Restore**.
4. At the end, dbpilot counts collections, documents, indexes and users, and checks that nothing is newer than the chosen second.
5. Database users keep the passwords that they had at that time. Allow addresses, set up a DNS name and set up backups with **another** bucket on the new database. Give applications its new address and CA file.

Do this as a **drill** every month, and delete the new database afterwards. The page shows when a restore was last proven and how long it took.

### Back up the controller

Under **Backups**, save a storage for **This controller**. You need a recovery key first. dbpilot then saves its own database every hour and after every operation, encrypted. Keep offline, together with the recovery key: the address, bucket and keys of this storage. Without them you cannot find the copy.

SSH keys that were added with `pnpm dbpilot server add` are files on the control server and are not in the copy. Keep them somewhere else too.

### Delete a database

With backups, dbpilot offers to make a last one and keep it. Backups of a deleted database stay in the bucket and can still be restored. dbpilot never deletes them, so delete the bucket in Cloudflare yourself when you do not need them any more.

Type its name to confirm. MongoDB stops and the firewall closes. The data files stay in `/var/lib/mongodb`, and the server cannot hold another database until you install Ubuntu again. If the server is already gone, choose that option, so that dbpilot only forgets it.

## Common problems

| Problem | Likely cause | Fix |
|---|---|---|
| `Permission denied (publickey)` | Wrong user, key or file permissions | Repeat step B2 |
| `sudo: a password is required` | Missing sudoers file | Repeat step B2 |
| Fingerprint does not match | Server was reinstalled, or the connection is intercepted | Stop. Compare again using the provider's web console |
| Connection times out | Provider firewall | Allow port 22 from the control VPS |
| Kernel is 6.19 or newer | Updates installed a newer kernel | Return to 6.8 before installing MongoDB. [Steps for AWS](./08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb) |
| AVX check prints 0 | The VPS plan hides CPU features | Choose another plan or provider |
| A creation fails with `ufw firewall is active` | Two firewalls would conflict | Run `sudo ufw disable`, then press Continue |
| `The server helper is not built` | `pnpm build` was not run | Run it on the control VPS, then press Continue |
| An application times out | Its address is not allowed | Allow it on the database page **and** in the provider's firewall |
| `The bucket lock is set, but the storage still deletes locked files` | The API token cannot change bucket locks, or another rule is in the way | Check the token, then set up backups again |
| R2 returns `SignatureDoesNotMatch` | Wrong secret or endpoint | Recreate the token and check the account ID |
