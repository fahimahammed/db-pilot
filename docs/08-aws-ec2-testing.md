# 8. Test dbpilot on AWS EC2 with 4 servers

A step-by-step guide for beginners. At the end you have four Ubuntu servers on AWS, one **control** server that runs dbpilot and three **database** servers (`db1`, `db2`, `db3`) that dbpilot manages. Everything is created with commands. You click in the AWS console only to create the first access key.

After this page, continue with the [README](../README.md#6-create-and-use-a-database) to create a database, and with the [human testing guide](./05-human-testing-guide.md) to test it.

> These steps are tested in pieces, not yet end to end. Correct this page as you go.

## What you get

```mermaid
flowchart LR
    PC["Your Mac"]
    subgraph VPC["One VPC, one region"]
        CV["control<br/>dbpilot console<br/>sg-control"]
        subgraph Z["sg-db"]
            A["db1"]
            B["db2"]
            C["db3"]
        end
    end
    R2[("R2 or S3<br/>backups")]
    PC -->|"HTTPS 443"| CV
    PC -->|"SSH 22, your IP only"| CV
    CV -->|"SSH 22 and 27017, private IP"| Z
    A <-->|"27017"| B
    B <-->|"27017"| C
    A <-->|"27017"| C
    Z -->|"443 out"| R2
```

| Server | Job | Image | Type | Disk |
|---|---|---|---|---|
| `control` | Runs dbpilot. Has an Elastic IP, so its address survives a stop and start | Ubuntu 24.04 x86_64 | `t3.medium` | 40 GB encrypted |
| `db1`, `db2`, `db3` | Run MongoDB. Each is in its own subnet | Ubuntu 24.04 x86_64 | `t3.medium` | 40 GB encrypted |

Also created: one VPC, an internet gateway, a route table, 4 subnets, 2 security groups, and **one SSH key pair for all four servers**.

| Security group | Inbound |
|---|---|
| `sg-control` | 22 from your IP only. 80 and 443 from your IP, or from the internet if you open them (see step 1.5) |
| `sg-db` | 22 and 27017 from `sg-control`. 27017 between database servers |

SSH and MongoDB are never open to the internet.

## Costs and limits

- Four `t3.medium` servers cost about **US$0.17 per hour** in total, plus disks and the Elastic IP. Check the current price in your region.
- Four servers use **8 vCPUs**. A new AWS account can have a lower limit.
- `t3` servers slow down after long heavy use. They are fine for function tests, not for speed or recovery-time results.
- Stopping servers is not enough for a long break. Disks and the Elastic IP are still charged. Delete everything with `make destroy` (step 7).
- Do not choose Graviton types such as `t4g`. They are `arm64`, and dbpilot tests `amd64`.

## Before you start

You need:

- A Mac or Linux computer with `python3` (3.9 or newer), `curl`, `git` and `ssh`.
- An AWS account.
- A domain whose DNS you can edit, such as `dbpilot.example.com`, for the HTTPS certificate.
- This repository: `git clone https://github.com/fahimahammed/db-pilot.git ~/Projects/dbpilot`

Each command below says where to run it:

| Label | Where |
|---|---|
| **MAC** | Your computer, in `~/Projects/dbpilot/infra/aws-lab` |
| **CONTROL** | The control server. Log in with `ssh -F .ssh_config control` |
| **BROWSER** | The dbpilot console |

Nothing is installed globally. Python packages and the AWS CLI go into `infra/aws-lab/venv`, Pulumi into `.tools/`, AWS keys into `infra/aws-lab/.aws/`, and Pulumi's state into `infra/aws-lab/.state/`. All of them are git-ignored.

## Step 1: Create the four servers

### 1.1 Create an AWS access key (the only click-through step)

In the AWS console open **your name, then Security credentials, then Create access key**. Save the access key ID and the secret. Prefer an IAM user over the root user, with EC2 and VPC permissions. See the note about organization limits below.

### 1.2 Install the tools (MAC)

```bash
cd ~/Projects/dbpilot/infra/aws-lab
make setup
make check
```

`make setup` creates the Python environment, installs Pulumi and the AWS CLI, and creates the `.aws/` and `.state/` folders. `make check` prints the versions.

### 1.3 Give the project your AWS key (MAC)

```bash
make aws-bootstrap          # paste: access key id, secret, region ap-southeast-1, output json
```

Then choose **one**:

```bash
make aws-user               # creates a small IAM user with only EC2 rights (recommended)
make aws-use-bootstrap      # use the key itself, if your organization blocks creating IAM users
```

`aws-user` fails with `AccessDenied ... explicit deny in a service control policy` when your organization forbids `iam:CreateUser`. Then use `aws-use-bootstrap`. Check who you are:

```bash
make check                  # the Arn must be your user
```

If your key is already in `~/.aws` as the `[default]` profile, run `make aws-import` instead of `make aws-bootstrap`. It copies that profile into the project.

### 1.4 Create the SSH key and the settings (MAC)

```bash
make key                    # one ed25519 key, ~/.ssh/dbpilot-lab, for all four servers
make config                 # creates the stack, sets public_key, my_ip (your current IP) and the region
```

The default region is `ap-southeast-1`. Change it with `make set K=aws:region V=us-east-1`, and `AWS_REGION=us-east-1` on later commands.

### 1.5 Open web ports for the certificate (MAC)

A real domain needs ports 80 and 443 open to the internet, because Let's Encrypt checks the server from outside. Without them the browser shows `ERR_SSL_PROTOCOL_ERROR`.

```bash
make open-web
```

### 1.6 Preview, then create (MAC)

```bash
make preview                # read it. It must show about 29 resources to create
make up                     # type "yes". It takes 3 to 5 minutes
make outputs                # note control_public_ip and the private IPs of db1, db2, db3
make status                 # 4 running servers
```

If `make up` fails with `VcpuLimitExceeded`, request a higher limit in the console under **Service Quotas, Amazon EC2, Running On-Demand Standard instances**, or use `make set K=instance_type V=t3.small`.

## Step 2: Connect to the servers

The database servers have no public access. SSH reaches them through `control`. Plain `ssh -i KEY -J ...` sends the key only to the last server, so the jump host answers `Permission denied (publickey)`. This writes a small config that fixes it:

```bash
make ssh-config             # writes .ssh_config
```

Test all four servers (MAC):

```bash
for n in control db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'hostname; uname -r'; done
```

Now give dbpilot its own key on `control` and let it into the database servers:

```bash
make servers
```

This creates `/var/lib/dbpilot/.ssh/dbpilot_lab` on `control` (the private key never leaves it), creates the user `dbpilot` on each database server, and tests from `control`. Each server must print `READY`. It is safe to run again.

> **Your IP changes.** The SSH rule allows only the IP you had at `make config`. If SSH says `Operation timed out`, your IP changed (a new Wi-Fi, a hotspot, or a provider that rotates addresses). Run `make config`, then `make up`, then try again.

## Step 3: Fix the kernel before installing MongoDB

**Do not skip this.** On 2026-12-16, Ubuntu's normal AWS kernel for 24.04 was **7.0**. MongoDB warns that kernels 6.19 to 7.0.13 can crash it. Check (MAC):

```bash
for n in db1 db2 db3; do echo "== $n"; ssh -n -F .ssh_config $n 'uname -r'; done
```

If they show 7.0, fix one server at a time (MAC):

```bash
./fix-kernel.sh db1
./fix-kernel.sh db2
./fix-kernel.sh db3
```

For each server the script installs the 6.8 AWS kernel, removes the 7.0 packages (only after it sees a 6.8 kernel in `/boot`), reboots, waits up to 5 minutes and prints the new kernel. The last line must show `6.8.0-...-aws`.

Use it only on new, empty servers. If one does not come back, terminate it in the console, run `make up` to create it again, then repeat steps 2 and 3 for it.

The same steps by hand, on a database server:

```bash
sudo apt update && sudo apt install -y linux-aws-lts-24.04
ls /boot/vmlinuz-6.8*                       # must list a 6.8 kernel before you continue
sudo apt purge linux-aws linux-image-aws linux-headers-aws
dpkg -l 'linux-image-*' | grep ^ii          # list the installed kernels
sudo apt purge <EACH_INSTALLED_IMAGE_NEWER_THAN_6.8>
sudo update-grub && sudo reboot
```

Answer **No** if asked whether to abort removing the running kernel. Never remove the 6.8 kernel.

## Step 4: Get the trusted fingerprints

dbpilot shows each server's SSH fingerprint and asks you to confirm it. Accept it only if it matches a value from a trusted source, so nobody can pose as your server. AWS prints the real fingerprint in the boot log (MAC):

```bash
make fingerprints
```

Write down the three `ED25519` lines (the part that starts with `SHA256:`). AWS keeps them only in the log of the first start. If the command says `not in the AWS log any more`, which is common after the kernel fix reboots, read them over SSH instead:

```bash
make fingerprints-ssh
```

That is good enough for a throwaway lab, because you just created the servers. A fingerprint does not change on reboot. It changes when a server is replaced. Details and what to do on a mismatch: [infra/aws-lab/README.md, step O](../infra/aws-lab/README.md#o-get-the-trusted-fingerprints).

## Step 5: Install dbpilot and add the servers

1. **Point your domain at `control`.** Create an `A` record for `dbpilot.example.com` with `control_public_ip`. Wait until `dig +short dbpilot.example.com` prints it. A rebuilt lab gets a new IP, so change the record again.
2. **Install dbpilot on `control`.** Log in with `ssh -F .ssh_config control`, then follow [README section 3](../README.md#3-install-dbpilot-on-the-control-server) (the installer needs release 0.1.3 or newer). Skip 3.2, you did it in step 1.5.
3. **Add the database servers** as in [README section 5](../README.md#5-add-the-servers-to-dbpilot). Use:

| Name | Address | User | Key |
|---|---|---|---|
| `db1` | `db1_private_ip` | `dbpilot` | `/var/lib/dbpilot/.ssh/dbpilot_lab` |
| `db2` | `db2_private_ip` | `dbpilot` | same |
| `db3` | `db3_private_ip` | `dbpilot` | same |

Always give dbpilot the **private** IPs. They stay the same after a stop and start. Accept each fingerprint only if it matches step 4.

4. **Create the database.** For one node, start with `db1` and enter its **private** IPv4 address as the server's own address. If your app is outside the VPC, also enter an Elastic IP as the public address. For three nodes, choose **Three servers, highly available**. Continue with [README section 6](../README.md#6-create-and-use-a-database).

Two firewalls apply now: the AWS security group and the one dbpilot manages inside each server. Both must allow a connection. When you test that dbpilot blocks an address, first allow that address in the security group. Otherwise you are testing AWS, not dbpilot.

## Step 6: Failure tests

**Stopping an instance is not a crash.** It shuts Ubuntu down cleanly, so MongoDB hands over politely. Test both:

| Test | How | What it proves |
|---|---|---|
| Planned stop | **Stop instance** in the console | Clean handover |
| Real crash | On the server: `echo o \| sudo tee /proc/sysrq-trigger` | Automatic failover after sudden power loss |
| Crash and return | On the server: `echo b \| sudo tee /proc/sysrq-trigger` | Failover, then rejoining |
| Server destroyed | **Terminate instance** | Replacing a member |
| Zone lost | Crash every server in one zone | Placement across zones |

The `sysrq` commands cut power immediately, without saving anything. Use them only on throwaway servers. Removing a security group rule does **not** reliably cut open connections, so it is not a good network failure test.

## Step 7: Delete everything

```bash
make destroy                # type "yes"
```

It then lists leftover instances and Elastic IPs. Both lists must be empty. If you only want the files gone as well, `make clean-all` destroys, then removes the venv and the Pulumi state. Do not delete `infra/aws-lab/.state/` while servers exist, or Pulumi can no longer delete them.

To remove the small IAM user made by `make aws-user`, see the end of [infra/aws-lab/README.md](../infra/aws-lab/README.md).

## Check list before you spend money

- [ ] An AWS Budget alert exists
- [ ] `make preview` shows only what you expect
- [ ] You know `make destroy`
- [ ] Ports 80 and 443 are open to the internet only while testing

## Troubleshooting

| Problem | Fix |
|---|---|
| `The config profile (dbpilot-lab) could not be found` | Run step 1.3 |
| `AccessDenied ... service control policy` on `make aws-user` | Use `make aws-use-bootstrap` |
| `security group name cannot begin with sg-` | Already fixed in `__main__.py`. Pull the latest code |
| `Operation timed out` on SSH | Your IP changed. `make config`, then `make up` |
| `Permission denied (publickey)` from the jump host | Use `ssh -F .ssh_config db1`, not `ssh -i ... -J ...` |
| `make servers` asks `Overwrite (y/n)?` | Press Ctrl+C. Update `prepare-servers.sh` |
| `READY` missing | Run `make servers` again, then check `sudo visudo -c` on that server |
| `./fix-kernel.sh` says no 6.8 kernel | It stops before it removes anything. Run `ssh -F .ssh_config db1 'sudo apt-get update && apt-cache policy linux-aws-lts-24.04'` |
| `ERR_SSL_PROTOCOL_ERROR` | Step 1.5, DNS pointing at the Elastic IP, then wait. `HTTP 429` from Let's Encrypt means wait up to an hour |
| `VcpuLimitExceeded` | Request a higher quota or use a smaller `instance_type` |
| `pulumi: command not found` or asks for a stack name | Use `make` targets, or `make shell` for a shell with the right settings |
