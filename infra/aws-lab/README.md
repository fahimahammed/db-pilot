# AWS lab for dbpilot

Create **4 test servers on AWS**, install dbpilot on one of them, add the other three as database servers, and test it, with short `make` commands. The code is Pulumi (Python).

| Server | Job | SSH key |
|---|---|---|
| `control` | Runs the dbpilot console. Fixed public address (Elastic IP) | `~/.ssh/dbpilot-control` |
| `db1`, `db2`, `db3` | Run MongoDB. Reached only through `control` | `~/.ssh/dbpilot-db` |

Follow the steps in order, from A to Z. Run every command on your computer, in this folder:

```bash
cd ~/Projects/dbpilot/infra/aws-lab
```

> Servers cost money while they run, about **US$0.17 per hour** for all four, plus disks and the Elastic IP. The last step (Z) deletes everything.

## The short version

When you have done it once and know the steps:

```bash
make setup aws-bootstrap aws-use-bootstrap   # tools and AWS login (A to E)
make key config open-web                     # two SSH keys, settings, web ports (F to H)
make up                                      # 4 servers (J)
make ssh-config fingerprints kernel          # SSH names, fingerprints, kernel 6.8 (L to N)
make install                                 # dbpilot on control, prints the setup code (O)
#   browser: create the owner (P)
make servers add-servers                     # dbpilot gets the db key, adds db1 to db3 (Q, R)
make lab-test                                # every check PASS (S)
#   then the tests in step T, and finally: make destroy
```

## What you will have at the end

- A VPC with 4 subnets in 3 zones, an internet gateway and 2 security groups (firewalls).
- Two SSH key pairs in AWS: `dbpilot-lab-control` and `dbpilot-lab-db`.
- On `db1`, `db2`, `db3`: the user `dbpilot`, made at first boot, opened by the database key, with full `sudo` in `/etc/sudoers.d/dbpilot-lab`. That is main README step 4.2, already done. dbpilot deletes that file when the database is ready, and the user can then run only dbpilot's own helper.
- dbpilot on `control`, with the database key at `/var/lib/dbpilot/.ssh/dbpilot_db`.

What is open:

| Port | Open to |
|---|---|
| 22 on `control` | Your IP only |
| 80, 443 on `control` | The internet, after `make open-web` (the certificate needs it) |
| 22 on `db1` to `db3` | `control` only |
| 27017 on `db1` to `db3` | `control` and each other. Also your IP after `make open-mongo` |

**Why two keys.** Whoever has the control key can manage dbpilot's server, and whoever has the database key can log in to the database servers. Keeping them apart lets you give dbpilot only the key it needs. In this lab the database key also opens the `ubuntu` user of the database servers, who has full `sudo`. That is fine for a test lab. On real servers, give dbpilot a key that opens only the `dbpilot` user (main README section 4).

Everything stays inside the project folder. Nothing is installed globally:

| What | Where |
|---|---|
| Python packages and the AWS CLI | `venv/` |
| Pulumi | `../../.tools/pulumi` |
| AWS keys | `.aws/` |
| Pulumi state (what exists in AWS) | `.state/` |
| SSH names, saved fingerprints | `.ssh_config`, `.fingerprints` |

The two SSH keys are the only files outside the folder, in `~/.ssh/`.

## Words you will see

- **Pulumi:** the tool that creates the servers from code. `make up` runs it.
- **Stack:** one copy of the lab. This lab uses one stack called `dev`.
- **Security group:** the firewall AWS puts around a server.
- **Elastic IP:** a fixed public address that does not change when you stop the server.
- **Private IP:** a server's address inside AWS. Servers talk to each other with it.
- **Jump host:** `control`. You reach the database servers by going through it.
- **Fingerprint:** a short code that identifies a server's SSH host key. You compare it to be sure you talk to the real server.

## A. What you need

- A Mac or Linux computer with `python3` (3.9 or newer), `curl`, `git` and `ssh`. Check:

  ```bash
  python3 --version
  git --version
  ```

- An AWS account with a card.
- This repository on your computer.
- Nothing else. A domain of your own is optional: without one, the console uses a free `sslip.io` name (step O).

## B. Get an AWS access key (the only step in the browser)

1. Sign in to the [AWS console](https://console.aws.amazon.com).
2. Click your name (top right), then **Security credentials**, then **Create access key**.
3. Choose **Command Line Interface (CLI)**, finish, and copy the **access key ID** and the **secret access key**. The secret is shown once.

Use an IAM user with EC2 and VPC permissions if you can, not the root user.

## C. Install the tools

Run on your computer:

```bash
make help
make setup
make check
```

`make help` lists every command. `make setup` creates `venv/`, installs Pulumi and the AWS CLI, and makes the `.aws/` and `.state/` folders. It takes a minute or two.

✅ **You should see** at the end of `make setup`: `Done. Next: make aws-bootstrap aws-user key config`.

## D. Log in to AWS

```bash
make aws-bootstrap
```

It asks four questions. Paste the key from step B and answer the rest:

```
AWS Access Key ID:      <paste>
AWS Secret Access Key:  <paste>
Default region name:    ap-southeast-1
Default output format:  json
```

✅ **You should see** your user's `Arn`, such as `arn:aws:iam::123456789012:user/you`.

Already ran a plain `aws configure` once? Then run `make aws-import` instead. It copies that login into the project.

## E. Save the login for Pulumi

Choose **one**:

```bash
make aws-user               # creates a small IAM user with only EC2 rights (best)
make aws-use-bootstrap      # uses your own key instead
```

Some companies and schools block creating IAM users. Then `make aws-user` stops with `AccessDenied ... explicit deny in a service control policy`. That is not your mistake. Run `make aws-use-bootstrap` instead.

Check it worked:

```bash
make check
```

✅ **You should see** the versions of Python, the AWS CLI and Pulumi, and your user in `Arn`.

If you used `make aws-user`, delete the first key now. If you used `make aws-use-bootstrap`, **do not** run this, because it is your only key:

```bash
make aws-bootstrap-delete
```

## F. Create the two SSH keys

```bash
make key
```

✅ **You should see** `Created /Users/<you>/.ssh/dbpilot-control` and `Created /Users/<you>/.ssh/dbpilot-db`. If a key exists, it is kept.

| Key | Opens | Who uses it |
|---|---|---|
| `~/.ssh/dbpilot-control` | `control` as `ubuntu` | You |
| `~/.ssh/dbpilot-db` | `db1`, `db2`, `db3` as `ubuntu` and as `dbpilot` | You, and dbpilot on `control` (step Q copies it there) |

Only the `.pub` files go to AWS. Never share or commit the files without `.pub`.

## G. Create the stack and settings

```bash
make config
```

It creates the stack `dev` and sets both public keys, **your current IP** (so only you can SSH in) and the region. The last lines show the settings: `control_public_key`, `db_public_key`, `my_ip` and `aws:region`.

> `make config` writes your IP and keys into `Pulumi.dev.yaml`. Do not commit that file with your own values.

Used the older one-key lab before? `make config` removes its old `public_key` setting. The next `make up` then **replaces all four servers**, because a server's key cannot change after it starts.

## H. Open the web ports

```bash
make open-web
```

dbpilot's console needs HTTPS, and Let's Encrypt must reach `control` on ports 80 and 443 to give it a certificate. Without this, `make install` stops at its port check.

## I. Check the vCPU limit (new accounts)

Four `t3.medium` use 8 vCPUs, and a new account can have a lower limit. Check before you build:

```bash
make shell
aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --query 'Quota.Value'
exit
```

It must print `8.0` or more. If it is lower, ask for more:

```bash
make shell
aws service-quotas request-service-quota-increase --service-code ec2 --quota-code L-1216C47A --desired-value 16
exit
```

If the quota commands say `AccessDenied`, skip this step. If `make up` later fails with `VcpuLimitExceeded`, come back here or use a smaller type: `make set K=instance_type V=t3.small`.

## J. Preview, then create

```bash
make preview
```

It lists what will be created and changes nothing. Read it. ✅ **You should see** `29 to create` (30 after `make open-mongo`).

```bash
make up
```

Type `yes` when asked. It takes 3 to 5 minutes.

```bash
make outputs
make status
```

`make outputs` prints the addresses. `make status` must show 4 running servers.

## K. Allow SSH from your current IP

Your home or office IP can change (a new Wi-Fi, a hotspot, or a provider that rotates addresses). The firewall allows only the IP you had at step G. If SSH ever says `Operation timed out`, run:

```bash
make my-ip
```

It sets your current IP and runs `pulumi up`. The preview must show only the rules for your IP changing. Type `yes`.

## L. Make SSH easy

```bash
make ssh-config
```

It writes `.ssh_config`, so you can log in by name. `control` uses the control key, and `db1` to `db3` use the database key and go through `control`. Test all four:

```bash
for n in control db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'hostname; uname -r'; done
```

✅ **You should see** four host names and a kernel for each. The first time, SSH says it added the host to known hosts. That is fine.

Do not use `ssh -i KEY -J ...`. It sends the key only to the last server, so the jump host answers `Permission denied (publickey)`. Always use `ssh -F .ssh_config <name>`.

## M. Save the trusted fingerprints

Do this **now**, before step N. The kernel fix reboots the servers, and AWS then drops the fingerprints from the boot log.

```bash
make fingerprints
```

✅ **You should see**, for each of `db1`, `db2`, `db3`, one line ending in `(ED25519)`, then `Saved in .fingerprints`:

```
== db1
256 SHA256:LDOf3fHO849jaPezatpu1hMRjtgNEPwbg5aDyR5hk+k root@ip-10-0-2-195 (ED25519)
```

**Why.** The first time dbpilot connects to a server, it shows the server's fingerprint and asks whether to trust it. If you say yes without checking, someone between dbpilot and the server could answer in its place and receive dbpilot's key and commands. AWS wrote these values when each server first started, and you read them through your AWS login, a separate route. So they are a value you can trust. Step R prints them next to what dbpilot shows.

If it prints `not in the AWS log any more`, run `make fingerprints-ssh`. That reads them from the servers over SSH. It proves less, but is fine for servers you created minutes ago. Copy those values by hand when you compare in step R.

A fingerprint stays the same after a reboot. It changes only when a server is **replaced**, for example after `make destroy` and `make up`. Then run `make fingerprints` again.

## N. Move the database servers to kernel 6.8

The Ubuntu image on AWS starts with kernel 7.0, and MongoDB can crash on kernels 6.19 to 7.0.13. dbpilot's check blocks them (main README step 4.3).

```bash
make kernel
```

For each database server in turn, it installs the 6.8 AWS kernel, reboots into it, removes 7.0 and reboots once more. It never removes the kernel that runs. About 5 minutes per server.

✅ **You should see** `OK` three times. Check:

```bash
for n in db1 db2 db3; do ssh -n -F .ssh_config $n 'uname -r'; done     # 6.8.0-...-aws, three times
```

If a server does not come back, terminate it in the AWS console, then `make up ssh-config fingerprints` and `./fix-kernel.sh db1` (with its name).

## O. Install dbpilot on `control`

```bash
make install
```

This is main README section 3. It:

1. Uses the name `<control-ip>.sslip.io` for the console, for example `13-212-5-9.sslip.io`. That free public name points at the IP inside it, so you need no domain of your own. To use your own, set its `A` record to `control_public_ip` and run `make install DOMAIN=db.example.com`.
2. Checks that the name points at `control` and that port 80 is open.
3. Downloads the installer of the newest release on `control` and runs it. The installer checks the release signature before it changes anything. For another version: `make install VERSION=0.1.3`.

✅ **You should see** at the end `dbpilot <version> is installed.`, a **setup code**, and the address of the console. Copy the setup code. It is shown once.

> The lab installs a **published release**. To test changes that are not released yet, publish a release first. The installer accepts only releases signed with the dbpilot release key.

## P. Create the owner (browser)

Open the address from step O, such as `https://13-212-5-9.sslip.io/`. The first visit can take a minute while the certificate is created.

1. Enter the setup code, your email and a password of at least 12 characters.
2. Scan the QR code with an authenticator app, enter the code, and store the backup codes.
3. Create the **recovery key** when the console asks, and keep it offline.

That is main README step 3.4.

## Q. Give dbpilot the database key

```bash
make servers
```

It:

1. Copies `~/.ssh/dbpilot-db` to `control` as `/var/lib/dbpilot/.ssh/dbpilot_db`, owned by `dbpilot`, readable by it only. The key travels inside the SSH connection, never on a command line, and the script checks that it arrived unchanged.
2. Waits until each database server has finished its first boot and has the user `dbpilot`.
3. Logs in from `control`, as `dbpilot`, to each database server and runs `sudo`.

✅ **You should see** `db1 (10.0.2.x): READY` and the same for `db2` and `db3`.

## R. Add the database servers to dbpilot

```bash
make add-servers
```

For each of `db1`, `db2`, `db3`, it runs on `control`:

```bash
sudo -u dbpilot dbpilot server add --name db1 --host <private IP> --user dbpilot --key /var/lib/dbpilot/.ssh/dbpilot_db
sudo -u dbpilot dbpilot server check db1
```

Before each one it prints the trusted fingerprint from step M. dbpilot then shows the fingerprint it sees and asks `Does this match your server? (yes/no)`.

- **They match:** type `yes`.
- **They differ:** type `no`. Check that you compared the same server. If it still differs, stop and find out why.

The script never answers for you. ✅ **You should see** `Saved db1` and `db1 is ready.` for each server. A `WARN` line is advice. A `BLOCK` line must be solved before you can create a database. The most common one is the kernel (step N).

Then, in the console, open **Servers** and give each server a **place**, its AWS zone, such as `aws ap-southeast-1b` for `db1`, `1c` for `db2` and `1a` for `db3` (`make outputs` and the AWS console show them). dbpilot then knows they are in different zones.

You can also add servers in the browser (**Servers**, **Add a server**), but the CLI is better here: the key stays on `control` and never passes through your browser.

## S. Check the whole lab

```bash
make lab-test
```

It only reads, and prints `PASS` or `FAIL` for each check:

| Group | Checks |
|---|---|
| Console | HTTPS with a valid certificate, the sign-in page, HTTP redirects to HTTPS, the API refuses requests without sign-in |
| Control | `dbpilot`, `caddy` and `dbpilot-update.path` run. The database key belongs to `dbpilot` with mode 600 |
| Firewall | SSH of `db1` to `db3` is closed to the internet |
| Database servers | Kernel 6.8, `control` logs in as `dbpilot`, the server is added, and `server check` says ready |

✅ **You should see** `21 passed, 0 failed`. Each `FAIL` names the step to repeat. If you used your own domain: `make lab-test DOMAIN=db.example.com`.

## T. Test dbpilot

Use fake data only. Write down each result (template: [docs/05-human-testing-guide.md](../../docs/05-human-testing-guide.md)): the test, the commit or release, `t3.medium`, the zones, `uname -r`, times and the result. `t3` servers are fine for testing functions, not for speed results.

### T1. Create a highly available database

In the console, open **Databases**, **Create database**, and choose **Three servers, highly available** with `db1`, `db2`, `db3`. Each server's own address is its **private** IP. If you will connect from your computer (T2), also enter each server's **public** IP (`make outputs`) as the address for applications.

✅ The operation page shows every step done. The database page shows one primary and two secondaries, each with a vote.

### T2. Connect from your computer

```bash
make open-mongo
make up                        # one rule is added: 27017 from your IP
```

In the console, on the database page:

1. Add a database user. Store the connection address shown **once**.
2. Under **Who can connect**, allow your IP (`curl -4 -s https://checkip.amazonaws.com`).
3. Download the CA file into this folder.

```bash
mongosh "<the address you stored>" --tlsCAFile ./<db>-ca.pem --eval 'db.runCommand({ hello: 1 }).isWritablePrimary'
```

✅ **You should see** `true`. Without the CA file, the connection must fail.

### T3. Failover after a power loss

This proves the main promise: when the primary dies, another server takes over by itself, and no confirmed write is lost.

1. Start the writer in a second terminal. It writes a numbered document every 100 ms with `w: "majority"`, and prints each number only after it is confirmed:

   ```bash
   mongosh "<the address you stored>" --tlsCAFile ./<db>-ca.pem --quiet failover-writer.js | tee writes.log
   ```

2. Stop dbpilot. Failover must work without it:

   ```bash
   ssh -F .ssh_config control 'sudo systemctl stop dbpilot'
   ```

3. Find the primary: the database page from T1, or the writer's server. Cut its power:

   ```bash
   make crash N=db1             # the primary's name. Type the name to confirm
   ```

   This is an instant reset, with nothing saved, like pulling the plug. An EC2 **Stop** is not the same, because it shuts down cleanly.

4. Watch the writer. It prints `FAILED` lines, then `RESUMED after N s`. That `N` is what users feel. **Target: 30 seconds or less.**
5. Wait until the old primary is back (about a minute), then stop the writer with Ctrl+C.
6. Check that no confirmed write is lost:

   ```bash
   grep -c '^OK' writes.log
   mongosh "<the address you stored>" --tlsCAFile ./<db>-ca.pem --quiet --eval '
     const want = new Set(require("fs").readFileSync("writes.log", "utf8").split("\n").filter((l) => l.startsWith("OK ")).map((l) => Number(l.split(" ")[1])));
     const have = new Set(db.getSiblingDB("lab_failover").writes.distinct("n"));
     print("missing:", [...want].filter((n) => !have.has(n)).length)'
   ```

   ✅ **You should see** `missing: 0`. A `FAILED` number may or may not exist afterwards. Both are fine.

7. Start dbpilot again:

   ```bash
   ssh -F .ssh_config control 'sudo systemctl start dbpilot'
   ```

   ✅ The database page shows the new primary, and the old one as a secondary that caught up (delay close to 0).

One pass proves little. Repeat T3 on other servers. The release gate is 100 passes.

### T4. Planned stop and start

```bash
make stop N=db2                # a clean EC2 stop
make start N=db2
```

✅ Writes continue while one server is down, and `db2` rejoins as a secondary. After a stop, AWS gives `db2` a **new public IP**. Its private IP stays, and dbpilot uses that. Only a client that reaches `db2` by its old public IP is affected. Change that server's application address on the database page.

### T5. The console is lost

```bash
make crash N=control
```

✅ The writer of T3, if it runs, keeps writing: the databases do not need dbpilot. After about a minute the console is back at the same address, because `control` has an Elastic IP.

### T6. More tests

From the main README, on the same lab:

- **Switch the primary** and **Test the firewall** on the database page ([section 6](../../README.md#6-create-and-use-a-database)).
- Backups and a restore ([section 7](../../README.md#7-backups-and-restore)). They need an S3 or R2 bucket.
- Two servers down: `make crash N=db1` and `make crash N=db2` together. Writes stop until one returns, and dbpilot never forces the replica set ([runbook R2](../../docs/07-operations-runbook.md#r2-two-nodes-are-down)).
- Removing dbpilot: `ssh -F .ssh_config control 'sudo dbpilot-uninstall'` (main README section 8).

When you finish, take back the test rule: `make set K=open_mongo_to_my_ip V=false` and `make up`, or delete the lab (step Z).

## U. Look at the lab at any time

```bash
make status               # stack, outputs and running servers
make outputs              # addresses only
make ssh                  # log in to control
make lab-test             # every check again
```

## V. Come back later

Open a new terminal and go to this folder. The Makefile sets everything else, so just run commands:

```bash
cd ~/Projects/dbpilot/infra/aws-lab
make check
```

If SSH times out, run `make my-ip` (step K). If the AWS key expired, repeat steps D and E.

## W. Change a setting

```bash
make set K=instance_type V=t3.small       # a smaller server type
make set K=aws:region V=us-east-1         # another region (before the first make up)
make preview
make up
```

To run `pulumi` or `aws` commands by hand, open a shell that already has the right settings:

```bash
make shell
```

## X. Use another region, profile or keys

Options go after the command:

```bash
make up AWS_REGION=us-east-1 AWS_PROFILE=dbpilot-lab STACK=dev
make key config CONTROL_KEY=~/.ssh/other-control DB_KEY=~/.ssh/other-db
```

Give the same `CONTROL_KEY` and `DB_KEY` to every later command (`ssh-config`, `servers`), or the SSH names use the default keys.

## Y. All commands

| Command | What it does |
|---|---|
| `make setup` | Creates `venv/`, installs Python packages, the AWS CLI and Pulumi, and makes `.aws/` and `.state/` |
| `make aws-bootstrap` | Logs in to AWS with your access key (asks questions) |
| `make aws-import` | Copies your plain `aws configure` login into the project |
| `make aws-user` | Creates a small IAM user with EC2 rights and saves it as profile `dbpilot-lab` |
| `make aws-use-bootstrap` | Uses your own key as profile `dbpilot-lab` (when IAM users are blocked) |
| `make aws-bootstrap-delete` | Deletes the first key from AWS and from `.aws/` |
| `make key` | Creates `~/.ssh/dbpilot-control` and `~/.ssh/dbpilot-db` if missing |
| `make config` | Creates stack `dev`, sets both public keys, your IP and the region |
| `make set K=name V=value` | Sets one Pulumi setting |
| `make open-web` | Opens ports 80 and 443 of `control` to the internet |
| `make open-mongo` | Opens 27017 of the database servers to your IP only |
| `make my-ip` | Allows your current IP (the rules for your IP change) |
| `make check` | Shows versions and who you are in AWS |
| `make preview` | Shows what would change. Changes nothing |
| `make up` | Creates or updates the servers (asks `yes`) |
| `make status` | Shows the stack and running servers |
| `make outputs` | Shows the addresses |
| `make ssh-config` | Writes `.ssh_config` with the names `control`, `db1`, `db2`, `db3` |
| `make fingerprints` | Prints and saves the real SSH fingerprints of `db1` to `db3` from the AWS boot log |
| `make fingerprints-ssh` | The same, read over SSH. For when the AWS log no longer has them |
| `make kernel` | Moves `db1` to `db3` to kernel 6.8, one after the other (`./fix-kernel.sh db1` for one) |
| `make install` | Installs dbpilot on `control`. Options `DOMAIN=` and `VERSION=` |
| `make servers` | Copies the database key to dbpilot on `control`, then tests the login to `db1` to `db3` |
| `make add-servers` | Adds `db1` to `db3` to dbpilot and runs its checks. You confirm each fingerprint |
| `make lab-test` | Checks the whole lab. Prints `PASS` or `FAIL` for each check |
| `make crash N=db1` | Cuts the power of one server at once. It boots again with the same addresses |
| `make stop N=db1` | Stops one server cleanly. `make start N=db1` starts it |
| `make ssh` | Logs in to `control` |
| `make shell` | Opens a shell with the lab's settings |
| `make destroy` | Deletes everything in AWS, then lists leftovers (must be empty) |
| `make clean` | Removes `venv/` and caches. Keeps `.state/` and `.aws/` |
| `make clean-all` | `destroy`, then `clean`, then removes the stack and `.state/` |

## Z. Delete everything

When you finish, delete the lab so it stops costing money:

```bash
make destroy
```

Type `yes`. ✅ **You should see** `29 deleted`, then the two leftover lists printed empty (instances and Elastic IPs).

To also remove the local files (the tools, the stack and its state):

```bash
make clean-all
```

Stopping the servers is not enough for a long break. Disks and the Elastic IP are still charged. Do not delete `.state/` while servers exist. Without it Pulumi cannot delete them, and you must delete them by hand in the AWS console.

If you made the small IAM user in step E, remove it with an admin login (not with the user you are deleting):

```bash
for k in $(aws iam list-access-keys --user-name dbpilot-lab-pulumi --query 'AccessKeyMetadata[].AccessKeyId' --output text); do
  aws iam delete-access-key --user-name dbpilot-lab-pulumi --access-key-id "$k"; done
aws iam detach-user-policy --user-name dbpilot-lab-pulumi --policy-arn arn:aws:iam::aws:policy/AmazonEC2FullAccess
aws iam delete-user --user-name dbpilot-lab-pulumi
```

## If something goes wrong

| What you see | What to do |
|---|---|
| `the AWS key of profile dbpilot-lab is missing or expired` | Get your current key, then `make aws-bootstrap aws-use-bootstrap` (steps D and E) |
| `This lab now uses two SSH keys` | `make key config` (steps F and G) |
| `Operation timed out` on SSH | Your IP changed. `make my-ip` (step K) |
| `AccessDenied ... service control policy` on `make aws-user` | `make aws-use-bootstrap` instead (step E) |
| `UnauthorizedOperation` | Your AWS user needs EC2 and VPC permissions |
| `VcpuLimitExceeded` | Step I, or `make set K=instance_type V=t3.small` |
| `missing required configuration variable` | `make config` |
| `Permission denied (publickey)` | Use `ssh -F .ssh_config <name>`, after `make ssh-config`. Check both keys exist in `~/.ssh` |
| `make install`: the name points at something else | Your own domain: set its `A` record to `control_public_ip`, wait, retry. With `sslip.io` this cannot happen |
| `make install`: port 80 times out | `make open-web up` (step H) |
| `dbpilot is not installed on control yet` | `make install` (step O) |
| `db1 has no user dbpilot` | The server was not made by this lab's `make up`, or its first boot failed. Read `ssh -F .ssh_config db1 'sudo cloud-init status --long'` |
| `READY` missing in `make servers` | Run it again. Then check that 22 is open from `control` to `db1` (security group `sg-db`) |
| The fingerprints in `make add-servers` differ | Type `no`. Compare the same server. A replaced server has new values: `make fingerprints` |
| `server check` shows `BLOCK` for the kernel | `make kernel` (step N) |
| `./fix-kernel.sh` says no 6.8 kernel | It stops before removing anything. `ssh -F .ssh_config db1 'sudo apt-get update && apt-cache policy linux-aws-lts-24.04'` |
| `ERR_SSL_PROTOCOL_ERROR` in the browser | Step H, then wait two minutes. `HTTP 429` from Let's Encrypt means wait up to an hour |
| `mongosh` times out | `make open-mongo up`, and allow your IP under **Who can connect** (step T2) |
| `pulumi: command not found` or it asks for a stack name | Use `make` commands, or `make shell` |

More background and the manual steps: [docs/08-aws-ec2-testing.md](../../docs/08-aws-ec2-testing.md).
