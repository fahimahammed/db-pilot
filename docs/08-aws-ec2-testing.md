# 8. Testing on AWS EC2

How to create the test servers on EC2. After this page, continue with the [setup guide](./04-setup-guide.md) and the [human testing guide](./05-human-testing-guide.md). Any other VPS provider also works, so use this page only for AWS.

These steps have not been run for this project yet. Correct this page as you go.

## The layout

```mermaid
flowchart LR
    PC["Your PC"]
    subgraph VPC["One VPC, one region"]
        CV["control<br/>sg-control"]
        subgraph Z["sg-db"]
            A["db1<br/>zone a"]
            B["db2<br/>zone b"]
            C["db3<br/>zone c"]
        end
    end
    R2[("Cloudflare R2")]
    PC -->|"SSH from your IP only"| CV
    CV -->|"22 and 27017, private IP"| Z
    A <-->|"27017"| B
    B <-->|"27017"| C
    A <-->|"27017"| C
    Z -->|"443 out"| R2
```

## What to create

| Setting | Control | Database, testing | Database, production |
|---|---|---|---|
| Instances | 1 | 1, 2 or 3 | 3 |
| Image | Ubuntu Server 24.04 LTS, 64-bit (x86), published by Canonical | Same | Same |
| Type | `t3.medium` | `t3.medium` | Non-burstable, such as the `m` or `r` family |
| Disk | 40 GB `gp3` | 40 GB `gp3` | Separate encrypted `gp3` data volume, XFS |
| Zone | Any | A different zone for each | A different zone for each |
| Security group | `sg-control` | `sg-db` | `sg-db` |

- **Do not choose Graviton types** such as `t4g` or `m7g`. They are `arm64`, and dbpilot tests `amd64` first.
- `t3` servers slow down after long heavy use when they run out of CPU credits. They are fine for function tests but not for speed or recovery-time results.

> **Automated:** [infra/aws-lab](../infra/aws-lab/README.md) creates the servers, key and security groups below with Pulumi. Not yet tried on AWS.

## Step 1: Security groups

Create both in the same VPC.

**`sg-control`, inbound:**

| Port | Source | Needed |
|---|---|---|
| 22 | My IP | Now |
| 443 | My IP | Phase 4 |
| 443 | `sg-db` | Phase 4, for metrics and logs |

**`sg-db`, inbound:**

| Port | Source | Needed |
|---|---|---|
| 22 | `sg-control` | Now |
| 27017 | `sg-db` | Now, for replication between the servers of one database |
| 27017 | Your test app's security group | Phase 1 |

Leave outbound open. Never add `0.0.0.0/0` to an inbound rule.

> Two firewalls now apply: the security group and the one dbpilot manages inside the server. Both must allow a connection. When testing that dbpilot blocks an address, first allow that address in the security group. Otherwise you are testing AWS, not dbpilot.

## Step 2: Launch the servers

1. Create an EC2 key pair of type ED25519 and download it.
2. Launch the servers with the settings above, and name them `control`, `db1`, `db2` and `db3`.
3. Use public subnets with a public IP, so that servers can download packages and reach R2. The security groups still block inbound access.
4. Require IMDSv2 and do not attach an IAM role. The servers do not need AWS permissions.
5. Attach an Elastic IP to `control`, because a normal public IP changes after stop and start.
6. Write down each database server's **private** IP. It stays the same after stop and start. Always give dbpilot this address.

Reach a database server through the control server:

```bash
ssh-add <KEY_FILE>.pem
ssh -J ubuntu@<CONTROL_PUBLIC_IP> ubuntu@<DB_PRIVATE_IP>
```

The default user is `ubuntu`. It can run `sudo` and creates the `dbpilot` user in the setup guide.

## Step 3: Fix the kernel before installing MongoDB

**Do not skip this.** On 2026-12-16, Ubuntu's normal AWS kernel package for 24.04 was version **7.0.0**. MongoDB warns that kernels 6.19 to 7.0.13 can crash it. Ubuntu also publishes an AWS kernel that stays on 6.8.

On every **database** server:

```bash
uname -r
```

If it shows 6.8, only run the first command below, so that updates keep it there. If it shows 6.19 or newer, run all of them:

```bash
sudo apt update && sudo apt install -y linux-aws-lts-24.04
ls /boot/vmlinuz-6.8*                       # must list a 6.8 kernel before you continue
sudo apt purge linux-aws linux-image-aws linux-headers-aws
dpkg -l 'linux-image-*' | grep ^ii          # list the installed kernels
sudo apt purge <EACH_INSTALLED_IMAGE_NEWER_THAN_6.8>
sudo update-grub && sudo reboot
```

If asked whether to abort removing the running kernel, answer **No**. Never remove the 6.8 kernel.

✅ **Expect after the reboot:** `uname -r` shows `6.8.0-...-aws`.

Do this on a new, empty server. If it does not come back, terminate it and launch another.

## Step 4: Get the trusted fingerprint

EC2 prints each server's SSH fingerprint in its system log on first boot. In the AWS console, open **Actions → Monitor and troubleshoot → Get system log**, or run:

```bash
aws ec2 get-console-output --instance-id <INSTANCE_ID> --latest --output text | grep -A6 'SSH HOST KEY FINGERPRINTS'
```

Use the ED25519 line as the trusted value in step B4 of the setup guide. Copy it soon after launch, because later log output can push it out.

## Step 5: Continue

1. [Setup guide](./04-setup-guide.md), sections A to C.
2. [Testing guide](./05-human-testing-guide.md), Part A on `db1`.
3. For Part B, start with a fresh `db1`. When you create the database, enter the instance's **private** IPv4 address as the server's own address. If your app is outside the VPC, also enter an Elastic IP as the public address.

## Failure tests on EC2

**Stopping an instance is not a crash.** It shuts Ubuntu down cleanly, so MongoDB hands over politely. Test both cases:

| Test | How | What it proves |
|---|---|---|
| Planned stop | **Stop instance** in the console | Clean handover |
| Real crash | On the server: `echo o \| sudo tee /proc/sysrq-trigger` | Automatic failover after sudden power loss |
| Crash and return | On the server: `echo b \| sudo tee /proc/sysrq-trigger` | Failover, then rejoining |
| Server destroyed | **Terminate instance** | Replacing a member |
| Zone lost | Crash every server in one zone | Placement across zones |

The `sysrq` commands cut power immediately, without saving anything. Use them only on throwaway servers.

Removing a security group rule does **not** reliably cut connections that are already open, so it is not a good network failure test.

## Control the cost

- [ ] Create an AWS Budget alert before launching anything
- [ ] Stop servers you are not using. Disks and the Elastic IP are still charged
- [ ] Remember that traffic between zones is charged
- [ ] When finished: terminate instances, delete leftover volumes and release the Elastic IP

Check current prices in the AWS Pricing Calculator.
