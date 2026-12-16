# 4. Setup guide

Prepare the control VPS and the database servers, then run dbpilot. Check the [prerequisites](./01-prerequisites.md) first.

| Section | Status |
|---|---|
| A. Prepare the control VPS | Usable today |
| B. Prepare the database servers | Usable today |
| C. Prepare R2 storage | Usable today |
| D. Run dbpilot on the control VPS | The console, servers and the API work from source. The rest is *target* |
| E. Create your first database | *Target*, Phase 1 and 3 |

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

> Full `sudo` is for the lab only. From slice 1A, dbpilot replaces it with permission to run just its own helper.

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

1. In Cloudflare, create a bucket such as `dbpilot-lab`. Use it for nothing else.
2. Create an R2 API token with **Object Read & Write** on that bucket only.
3. Save these in your password manager: account ID, access key ID and secret access key.
4. The endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, and the region is `auto`.

## D. Run dbpilot on the control VPS

### While building: run from source

*Works now for adding and checking servers. Tested with local SSH servers, not yet on a real VPS.*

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
pnpm build    # the web console. Repeat after every update of the code
pnpm start
```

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

### Packaged release

*Target: Phase 4.* The installer, HTTPS and your own address such as `dbpilot.example.com` are covered in [Production deployment](./06-production-deployment.md).

### Move to a new control VPS

Never run both at once.

1. Stop dbpilot on the old VPS and wait for running operations to finish.
2. Create a controller backup and restore it on the new VPS with your recovery key.
3. Check that all servers show as healthy.
4. Delete the old VPS.

## E. Create your first database

*Target: one node after Phase 1, three nodes after Phase 3.*

1. Add your servers. Every preflight check must pass.
2. Add the R2 storage.
3. Choose **1 node** or **3 nodes**, and the MongoDB version.
4. Review the plan and approve it.
5. Create a database and user. Save the password, because it is shown once.
6. Allow your app's IP address.
7. Copy the connection string and connect:

```bash
mongosh "mongodb+srv://<user>@<cluster>.db.example.com/<database>" --tlsCAFile ./dbpilot-ca.pem
```

## Common problems

| Problem | Likely cause | Fix |
|---|---|---|
| `Permission denied (publickey)` | Wrong user, key or file permissions | Repeat step B2 |
| `sudo: a password is required` | Missing sudoers file | Repeat step B2 |
| Fingerprint does not match | Server was reinstalled, or the connection is intercepted | Stop. Compare again using the provider's web console |
| Connection times out | Provider firewall | Allow port 22 from the control VPS |
| Kernel is 6.19 or newer | Updates installed a newer kernel | Return to 6.8 before installing MongoDB. [Steps for AWS](./08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb) |
| AVX check prints 0 | The VPS plan hides CPU features | Choose another plan or provider |
| R2 returns `SignatureDoesNotMatch` | Wrong secret or endpoint | Recreate the token and check the account ID |
