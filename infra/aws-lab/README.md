# AWS lab for dbpilot

Create **4 test servers on AWS** with a few commands: one `control` server for dbpilot and three database servers, `db1`, `db2` and `db3`. All four use **one SSH key**. The code is Pulumi (Python), driven by `make`, so you never type a long command.

Follow the steps in order, from A to Z. Every command says where to run it. Run all of them in this folder:

```bash
cd ~/Projects/dbpilot/infra/aws-lab
```

> Servers cost money while they run, about **US$0.17 per hour** for all four, plus disks and the Elastic IP. The last step (Z) deletes everything.

## What you will have at the end

| Server | Job |
|---|---|
| `control` | Runs the dbpilot console. Has a fixed public address (Elastic IP) |
| `db1`, `db2`, `db3` | Run MongoDB. No public access, reached through `control` |

Also created: a VPC with 4 subnets, an internet gateway, 2 security groups (firewalls) and one SSH key pair named `dbpilot-lab`. SSH and MongoDB are never open to the internet. Only ports 80 and 443 of `control` are, and only if you choose so (step H).

Everything stays inside the project folder. Nothing is installed globally:

| What | Where |
|---|---|
| Python packages and the AWS CLI | `venv/` |
| Pulumi | `../../.tools/pulumi` |
| AWS keys | `.aws/` |
| Pulumi state (what exists in AWS) | `.state/` |

## Words you will see

- **Pulumi:** the tool that creates the servers from code. `make up` runs it.
- **Stack:** one copy of the lab. This lab uses one stack called `dev`.
- **Security group:** the firewall AWS puts around a server.
- **Elastic IP:** a fixed public address that does not change when you stop the server.
- **Private IP:** a server's address inside AWS. Servers talk to each other with it.
- **Jump host:** `control`. You reach the database servers by going through it.

## A. What you need

- A Mac or Linux computer with `python3` (3.9 or newer), `curl`, `git` and `ssh`. Check:

  ```bash
  python3 --version
  git --version
  ```

- An AWS account with a card.
- This repository on your computer.
- A domain you can edit, such as `dbpilot.example.com`, if you want HTTPS for the dbpilot console.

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

## F. Create the SSH key

```bash
make key
```

This makes `~/.ssh/dbpilot-lab` (private) and `~/.ssh/dbpilot-lab.pub` (public) once. All four servers use it. If the key exists, it does nothing.

## G. Create the stack and settings

```bash
make config
```

It creates the stack `dev` and sets your public key, **your current IP** (so only you can SSH in) and the region. The last line shows the settings.

> `make config` writes your IP and key into `Pulumi.dev.yaml`. Do not commit that file with your own values.

## H. Open the web ports (only if you use a domain)

A real domain needs ports 80 and 443 open to the internet, because Let's Encrypt must reach the server to give it a certificate. Skip this step if you only test over SSH.

```bash
make open-web
```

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

It lists what will be created and changes nothing. Read it. ✅ **You should see** about `29 to create`.

```bash
make up
```

Type `yes` when asked. It takes 3 to 5 minutes.

```bash
make outputs
make status
```

`make outputs` prints the addresses. Write down `control_public_ip` and the `db1`, `db2`, `db3` **private** IPs. `make status` must show 4 running servers.

## K. Allow SSH from your current IP

Your home or office IP can change (a new Wi-Fi, a hotspot, or a provider that rotates addresses). The firewall allows only the IP you had at step G. If SSH ever says `Operation timed out`, run:

```bash
make my-ip
```

It sets your current IP and runs `pulumi up`. The preview must show only one rule changing (`control-ssh`). Type `yes`. Do this whenever SSH stops working.

## L. Make SSH easy

The database servers have no public address, so you must reach them through `control`. This command writes a small config so you can just type the server's name:

```bash
make ssh-config
```

Test all four servers:

```bash
for n in control db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'hostname; uname -r'; done
```

✅ **You should see** four host names and the kernel `7.0.0-...-aws` for each. The first time, SSH may say it added the host to known hosts. That is fine.

Do not use `ssh -i KEY -J ...`. It sends the key only to the last server, so the jump host answers `Permission denied (publickey)`. Use `ssh -F .ssh_config <name>`.

## M. Treat the servers as normal VPS servers

Pulumi only launched the servers. From here, they are four ordinary Ubuntu 24.04 servers, and you set up dbpilot with the [main README](../../README.md), exactly as on any VPS. This table shows what to use from the lab:

| Main README says | On this lab |
|---|---|
| Control server | `control`. Log in: `ssh -F .ssh_config control` |
| Database server (DB) | `db1`, `db2`, `db3`. Log in: `ssh -F .ssh_config db1` (through `control`) |
| Private IP | `db1_private_ip`, `db2_private_ip`, `db3_private_ip` from `make outputs` |
| Provider firewall (3.2) | Already done by Pulumi. Ports 80 and 443 open only if you ran `make open-web` |
| Domain (3.1) | `A` record for your domain, set to `control_public_ip` |
| Login user | `ubuntu`, who can use `sudo` |

Do these main README sections in order, on the servers named above:

1. **Section 3**, install dbpilot on `control`, then create the owner in the browser.
2. **Step 4.1** on `control`: create dbpilot's SSH key.
3. **Steps 4.2 to 4.4** on **each** of `db1`, `db2`, `db3`: check the kernel and CPU (the kernel needs a fix, see step N), create the `dbpilot` user with the public key, and note the fingerprint (AWS also prints it, see step O).
4. **Step 4.5** on `control`: test the login to each database server.
5. **Section 5** in the browser: add the three servers with their private IPs.
6. **Section 6** in the browser: create the database.

Two things are different on AWS:

- **The database servers have no public SSH.** Their firewall allows SSH only from `control`. Always log in with `ssh -F .ssh_config db1`. Do not use `ssh -i KEY -J ...`. It sends the key only to the last server, so the jump host answers `Permission denied (publickey)`.
- **Use private IPs** when you add servers in dbpilot. They stay the same after a stop and start.

## N. Fix the kernel on the database servers

This is step 4.2 of the main README, done by one script. AWS gives kernel 7.0, and MongoDB warns that it can crash on kernels 6.19 to 7.0.13. Move each database server to 6.8:

```bash
./fix-kernel.sh db1
./fix-kernel.sh db2
./fix-kernel.sh db3
```

Each run installs the 6.8 AWS kernel, removes the 7.0 one, reboots the server and waits up to 5 minutes for it to return. Use it only on new, empty servers. Check:

```bash
for n in db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'uname -r'; done
```

✅ **You should see** `6.8.0-...-aws` for all three. If a server does not come back, terminate it in the AWS console, run `make up` to create it again, then run `make ssh-config` and `./fix-kernel.sh` for it.

## O. Get the trusted fingerprints

This is step 4.4 of the main README. It protects you from a fake server, so it is worth five minutes.

### What a fingerprint is

Every server has a secret identity called its **SSH host key**. The **fingerprint** is a short code made from that key. It looks like this:

```
256 SHA256:LDOf3fHO849jaPezatpu1hMRjtgNEPwbg5aDyR5hk+k root@ip-10-0-2-195 (ED25519)
```

Two different servers never have the same fingerprint.

### Why you check it

The first time dbpilot connects to a database server, it shows that server's fingerprint and asks whether to trust it. If you click "yes" without checking, someone who sits between dbpilot and the server could answer in its place. dbpilot would then send its SSH key and its commands to that stranger.

If you compare the fingerprint with a value you got from a **trusted source**, you rule that out. Trust it only when the two match.

### Which source to trust

| Source | Trust | Why |
|---|---|---|
| The AWS boot log (`make fingerprints`) | Best | AWS wrote it when the server first started. You read it through your AWS login, a separate route from the network between dbpilot and the server |
| The server itself over SSH (`make fingerprints-ssh`) | Good enough for a test lab | A fake server would show its own fingerprint, so this proves little against an attacker. It is fine here, because you created these servers a few minutes ago |
| Nothing (click "yes") | Never | This is exactly what the check is meant to stop |

### Get the fingerprints

Run on your computer, in this folder:

```bash
make fingerprints
```

✅ **You should see**, for each of `db1`, `db2`, `db3`, one line ending in `(ED25519)`:

```
== db1
256 SHA256:LDOf3fHO849jaPezatpu1hMRjtgNEPwbg5aDyR5hk+k root@ip-10-0-2-195 (ED25519)
```

Copy the part that starts with `SHA256:` for each server and keep it somewhere you can see it while you add the servers in dbpilot (step S).

### If it prints "not in the AWS log any more"

AWS keeps the fingerprints only in the boot log of the **first** start, and the log is cut after many reboots. The kernel fix in step N reboots each server twice, so this is common. Then read them from the servers over SSH:

```bash
make ssh-config             # if you have not done it yet
make fingerprints-ssh
```

For a real server you would take the value from your provider's web console instead.

### Use it in dbpilot

In step S, dbpilot shows a fingerprint when you add each server. Compare it with your notes for **the same server**:

- **They match:** accept.
- **They do not match:** stop and do not accept. Check that you compared the right server (a `db1` value against `db2` looks like a mismatch). If it still differs, something is wrong with the connection or the server was replaced. Do not continue until you know why.

A fingerprint does not change when a server reboots. It changes when the server is **replaced** (for example after `make destroy` and `make up`), so read new values for a new lab.

## P. Shortcut: prepare the database servers in one command (optional)

Steps 4.1 and 4.3 of the main README create dbpilot's key on `control` and the `dbpilot` user on each database server by hand. This command does both, from your computer. Run it only **after** step Q (dbpilot installed). It stops with a message if there is no `dbpilot` user on `control` yet, because the key lives in dbpilot's folder:

```bash
make servers
```

✅ **You should see** `READY` three times. The key is then `/var/lib/dbpilot/.ssh/dbpilot_lab` on `control`, and the user is `dbpilot`. If you prefer to learn the steps, skip this and do 4.1 and 4.3 by hand.

## Q. Install dbpilot on `control`

Log in and follow [main README section 3](../../README.md#3-install-dbpilot-on-the-control-server):

```bash
ssh -F .ssh_config control
```

Point your domain's `A` record at `control_public_ip` first (`dig +short <domain>` must print it). A rebuilt lab gets a new IP, so change the record each time.

## R. Create the owner

[Main README step 3.4](../../README.md#34-create-the-first-owner), in the browser.

## S. Add the database servers

[Main README section 5](../../README.md#5-add-the-servers-to-dbpilot). Use the `dbpilot` user, the key `/var/lib/dbpilot/.ssh/dbpilot_lab` and the **private** IPs.

## T. Create a database

[Main README section 6](../../README.md#6-create-and-use-a-database). Enter the server's **private** IPv4 address as its own address.

## U. Look at the lab at any time

```bash
make status               # stack, outputs and running servers
make outputs              # addresses only
make ssh                  # log in to control
```

## V. Come back later

Open a new terminal and go to this folder. The Makefile sets everything else, so just run commands:

```bash
cd ~/Projects/dbpilot/infra/aws-lab
make check
```

If SSH times out, run `make my-ip` (step K).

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

## X. Use another region or profile

Options go after the command:

```bash
make up AWS_REGION=us-east-1 AWS_PROFILE=dbpilot-lab KEY=~/.ssh/other STACK=dev
```

## Y. All commands

| Command | What it does |
|---|---|
| `make setup` | Creates `venv/`, installs Python packages, the AWS CLI and Pulumi, and makes `.aws/` and `.state/` |
| `make aws-bootstrap` | Logs in to AWS with your access key (asks questions) |
| `make aws-import` | Copies your plain `aws configure` login into the project |
| `make aws-user` | Creates a small IAM user with EC2 rights and saves it as profile `dbpilot-lab` |
| `make aws-use-bootstrap` | Uses your own key as profile `dbpilot-lab` (when IAM users are blocked) |
| `make aws-bootstrap-delete` | Deletes the first key from AWS and from `.aws/` |
| `make key` | Creates `~/.ssh/dbpilot-lab` if missing |
| `make config` | Creates stack `dev`, sets public key, your IP and region |
| `make set K=name V=value` | Sets one Pulumi setting |
| `make open-web` | Opens ports 80 and 443 to the internet |
| `make my-ip` | Allows your current IP for SSH (one rule changes) |
| `make check` | Shows versions and who you are in AWS |
| `make preview` | Shows what would change. Changes nothing |
| `make up` | Creates or updates the servers (asks `yes`) |
| `make status` | Shows the stack and running servers |
| `make outputs` | Shows the addresses |
| `make ssh-config` | Writes `.ssh_config` with the names `control`, `db1`, `db2`, `db3` |
| `make fingerprints` | Prints the real SSH fingerprints of `db1`, `db2`, `db3` from the AWS boot log |
| `make fingerprints-ssh` | The same, read over SSH. For when the AWS log no longer has them |
| `make servers` | Optional shortcut (step P): key on `control`, user `dbpilot` on `db1`, `db2`, `db3`, then a `READY` test |
| `make ssh` | Logs in to `control` |
| `make shell` | Opens a shell with the lab's settings |
| `make destroy` | Deletes everything in AWS, then lists leftovers (must be empty) |
| `make clean` | Removes `venv/` and caches. Keeps `.state/` and `.aws/` |
| `make clean-all` | `destroy`, then `clean`, then removes the stack and `.state/` |
| `./fix-kernel.sh db1` | Moves a database server to kernel 6.8 and reboots it |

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
| `Operation timed out` on SSH | Your IP changed. Run `make my-ip` (step K) |
| `The config profile (dbpilot-lab) could not be found` | Redo steps D and E |
| `AccessDenied ... service control policy` on `make aws-user` | Run `make aws-use-bootstrap` instead (step E) |
| `InvalidClientTokenId` or `no valid credential sources` | `make check`. Redo steps D and E |
| `UnauthorizedOperation` | Your AWS user needs EC2 and VPC permissions |
| `VcpuLimitExceeded` | Step I, or `make set K=instance_type V=t3.small` |
| `unable to open state directory` | `make state`, or run `make setup` |
| `missing required configuration variable` | `make config` |
| `Permission denied (publickey)` from the jump host | Use `ssh -F .ssh_config db1`. Run `make ssh-config` first |
| `make servers` asks `Overwrite (y/n)?` | Press Ctrl+C and make sure `prepare-servers.sh` is up to date |
| `READY` missing | Run `make servers` again |
| `./fix-kernel.sh` says no 6.8 kernel | It stops before removing anything. Run `ssh -F .ssh_config db1 'sudo apt-get update && apt-cache policy linux-aws-lts-24.04'` |
| `ERR_SSL_PROTOCOL_ERROR` | Step H (ports 80 and 443), DNS (step P), then wait two minutes. `HTTP 429` from Let's Encrypt means wait up to an hour |
| `pulumi: command not found` or it asks for a stack name | Use `make` commands, or `make shell` |

More background and the manual steps: [docs/08-aws-ec2-testing.md](../../docs/08-aws-ec2-testing.md).
