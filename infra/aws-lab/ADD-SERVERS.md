# Add the lab servers to dbpilot

From a finished AWS lab to three database servers in the dbpilot console. These steps come from [docs/04-setup-guide.md](../../docs/04-setup-guide.md) and [docs/08-aws-ec2-testing.md](../../docs/08-aws-ec2-testing.md). They have not been run end to end yet, so correct this page as you go.

## Where each command runs

| Label | Where | How to get there |
|---|---|---|
| **LOCAL** | Your Mac, in `infra/aws-lab` | `cd ~/Projects/dbpilot/infra/aws-lab` |
| **CONTROL** | The control server | `ssh -F .ssh_config control` (from LOCAL) |
| **DB** | A database server | `ssh -F .ssh_config db1` (from LOCAL, also `db2`, `db3`) |
| **BROWSER** | The dbpilot console | `https://<YOUR_DOMAIN>/` |

Almost everything runs from **LOCAL**. You never need `make up` again for these steps.

The IPs below are from one lab. `make outputs` shows yours.

| Server | Private IP | Used for |
|---|---|---|
| `control` | 10.0.1.91 (public 18.138.0.141) | dbpilot console and the SSH key |
| `db1` | 10.0.2.194 | database |
| `db2` | 10.0.3.36 | database |
| `db3` | 10.0.4.61 | database |

Always give dbpilot the **private** IPs of the database servers, never the public ones.

## 1. LOCAL: SSH config

Database servers have no public address, so SSH must jump through `control`. Plain `ssh -i KEY -J ...` sends the key only to the last server, and the jump host answers `Permission denied (publickey)`. This writes a config file that sends the lab key to every hop:

```bash
cd ~/Projects/dbpilot/infra/aws-lab
make ssh-config
```

Test it:

```bash
for n in control db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'hostname; uname -r'; done
```

`.ssh_config` is git-ignored. If the servers are ever replaced, run `make ssh-config` again.

## 2. LOCAL: check the lab and the console

```bash
make status
curl -sSI https://<YOUR_DOMAIN>/ | head -3
```

You need 4 running servers and an answer from the console over HTTPS.

If HTTPS fails, see the troubleshooting table. The first install and the firewall for ports 80 and 443 are covered in [README.md](./README.md) (`make open-web`, `make up`) and in section D of the setup guide.

## 3. LOCAL: one key on `control` opens the database servers

```bash
make servers
```

This one command:

1. creates the key `/var/lib/dbpilot/.ssh/dbpilot_lab` on **CONTROL**, if it is missing (the private key never leaves that server);
2. creates the user `dbpilot` on **DB** `db1`, `db2` and `db3`, and lets that key in;
3. tests from **CONTROL**, with that key, and prints `READY` for each server.

It is safe to run again. Each server must print `READY`.

## 4. LOCAL: fix the kernel on the database servers

On 2026-12-16 the normal AWS kernel for Ubuntu 24.04 was 7.0. MongoDB warns that kernels 6.19 to 7.0.13 can crash it. Check:

```bash
for n in db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'uname -r'; done
```

- `6.8.x`: fine, skip to step 5.
- `7.0.x` or `6.19` or newer: run the fix, one server at a time:

```bash
./fix-kernel.sh db1
./fix-kernel.sh db2
./fix-kernel.sh db3
```

For each server the script installs the 6.8 AWS kernel, removes the 7.0 packages (only after it sees a 6.8 kernel in `/boot`), reboots, waits up to 5 minutes, and prints the new kernel. The last line must show `6.8.0-...-aws`.

Use it only on new, empty, throwaway servers. If a server does not come back, terminate it, launch another (`make up`), and run `make ssh-config`, `make servers` and the fix again for that server. The manual steps are in [docs/08, step 3](../../docs/08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb).

## 5. LOCAL: get the trusted fingerprints from AWS

The AWS system log is more trustworthy than SSH:

```bash
make shell
for n in db1 db2 db3; do
  echo "== $n"
  aws ec2 get-console-output --instance-id $(pulumi stack output ${n}_id) --latest --output text \
    | grep -A6 'SSH HOST KEY FINGERPRINTS' | grep -i ed25519
done
exit
```

Write the three `ED25519` fingerprints down. A kernel reboot does not change them. If the output is empty, the log has rolled over. Then get the fingerprint on that **DB** server with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, over a connection you already trust.

## 6. BROWSER: create the owner

Open `https://<YOUR_DOMAIN>/`.

1. Enter the one-time setup code from the installer, your email and a password.
2. Scan the QR code with an authenticator app and store the 10 backup codes. They are shown once.
3. Create the recovery key when asked and keep it offline.

The setup code works once. If you lost it, run `sudo -u dbpilot dbpilot --help` on **CONTROL** to see the options.

## 7. BROWSER: add the three servers

Choose **Add a server** for each:

| Name | Address | User | Key |
|---|---|---|---|
| `db1` | 10.0.2.194 | `dbpilot` | `/var/lib/dbpilot/.ssh/dbpilot_lab` |
| `db2` | 10.0.3.36 | `dbpilot` | same |
| `db3` | 10.0.4.61 | `dbpilot` | same |

When dbpilot shows a server's fingerprint, accept it **only** if it matches the value from step 5. Then run **Check** on each server. A check only reads from the server.

The command-line way, on **CONTROL**, is `sudo -u dbpilot dbpilot server add --name db1 --host 10.0.2.194 --user dbpilot --key /var/lib/dbpilot/.ssh/dbpilot_lab` and `sudo -u dbpilot dbpilot server check db1`. Run `dbpilot server add --help` first to confirm the arguments.

## 8. BROWSER: create the first database

Follow section E of [docs/04-setup-guide.md](../../docs/04-setup-guide.md).

1. Start with one server (`db1`). Enter its **private** IP as the server's own address.
2. For the three-server test, choose **Three servers, highly available**, or open the database and use **Add servers**.
3. If a preflight check fails (kernel, CPU, disk), fix it and retry. The setup guide lists common problems.

## 9. Backups and failure tests (optional)

- Backups need Cloudflare R2 keys. See section C and "Set up backups" in the setup guide. Skip this until the first database works.
- Failure tests are in [docs/08, "Failure tests on EC2"](../../docs/08-aws-ec2-testing.md). A stopped instance is not a crash. Use the `sysrq` crash commands only on these throwaway servers.

## 10. LOCAL: clean up

The servers cost about US$0.17 per hour in total while they run. Ports 80 and 443 are open to the internet for the certificate, so do not leave the lab running unused.

```bash
make destroy        # type "yes"; both leftover lists must be empty
```

Stopping servers is not enough for a long break. Disks and the Elastic IP are still charged.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Permission denied (publickey)` from the jump host | You used `ssh -i ... -J`. Run `make ssh-config`, then `ssh -F .ssh_config db1`. |
| SSH to a database server times out | Database servers allow SSH only from the control server. Use `ssh -F .ssh_config db1`. |
| `make servers` asks `Overwrite (y/n)?` | You have an old copy of the script. Update `prepare-servers.sh`. The key folder is readable only by `dbpilot`, so the check must use `sudo test -f`. |
| `READY` missing in step 3 | On that **DB** server check `/home/dbpilot/.ssh/authorized_keys` and run `sudo visudo -c`. Then run `make servers` again. |
| `./fix-kernel.sh` says no 6.8 kernel | The server could not install `linux-aws-lts-24.04`. It stops before it removes anything. Run `ssh -F .ssh_config db1 'sudo apt-get update && apt-cache policy linux-aws-lts-24.04'` and read why. |
| A server does not return after the kernel fix | Terminate it in AWS, launch another (`make up`), then repeat steps 1, 3 and 4 for it. |
| `ERR_SSL_PROTOCOL_ERROR` | Ports 80 and 443 must be open to the internet (`make open-web`, `make up`), DNS must point to the Elastic IP, and Caddy needs a certificate. On **CONTROL**: `sudo journalctl -u caddy -n 50 --no-pager \| grep -iE "obtain\|error"`. `HTTP 429` means Let's Encrypt is rate-limiting earlier failed attempts, so wait up to an hour. The browser may cache the failure: hard-refresh or use a private window. |
| `libatomic.so.1` missing | The installer in 0.1.3 or newer installs `libatomic1`. On an older install, on **CONTROL**: `sudo apt-get install -y libatomic1`. |
| `Cannot find module .../src/main.ts` | The release has no program files (0.1.2). Install 0.1.3 or newer. |
| `dbpilot is already installed here` | Remove the old install first (stop and disable `dbpilot.service` and `dbpilot-update.path`, delete their unit files, `/usr/local/bin/dbpilot`, `/opt/dbpilot`, `/var/lib/dbpilot`, `/var/lib/dbpilot-update`, `/etc/dbpilot`). Only do this on a server with no real data. |
| `Permission denied` on `/var/lib/dbpilot/...` | That folder belongs to the `dbpilot` user. Use `sudo`, or `sudo -u dbpilot` for commands. |
| dbpilot service fails | On **CONTROL**: `sudo journalctl -u dbpilot -n 30 --no-pager`. |
