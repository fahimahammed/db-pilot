# AWS lab for dbpilot

Pulumi (Python) code for **4 EC2 servers with one SSH key**: `control`, `db1`, `db2` and `db3`. Same layout as `idea-mvp/db-house/pulumi`. It follows [docs/08-aws-ec2-testing.md](../../docs/08-aws-ec2-testing.md).

> Not run against AWS yet. Read the `pulumi preview` before `pulumi up`.

## What it creates

- A VPC, an internet gateway, a route table and 4 public subnets, each server in its own subnet.
- 4 Ubuntu 24.04 x86_64 servers (`t3.medium`, 40 GB encrypted disk, IMDSv2). The AMI is looked up, so any region works.
- **One key pair, `dbpilot-lab`, for all four servers.** Only the public key goes to AWS.
- `sg-control`: SSH, 80 and 443 from your IP only. `sg-db`: SSH and 27017 from `sg-control`, 27017 between database servers.
- An Elastic IP on `control`.

SSH and MongoDB are never open to the internet. `my_ip` must be one `/32` address.

Four `t3.medium` servers cost roughly US$0.17 per hour in total, plus disks and the Elastic IP. Run `make destroy` when you finish.

## Nothing is installed globally

| What | Where |
| --- | --- |
| Python packages and the AWS CLI | `venv/` |
| Pulumi | `../../.tools/pulumi` |
| AWS credentials and config | `.aws/` |
| Pulumi state | `.state/` |

All of these are git-ignored (except `.tools`, which is ignored at the project level). The Makefile sets `PATH`, the AWS file locations and the Pulumi backend itself, so you do not need any `export` lines.

## Quick start

Run everything from this folder: `cd infra/aws-lab`.

```bash
make help                 # all commands
make setup                # venv, Python packages, AWS CLI, Pulumi
make aws-bootstrap        # log in with a root or admin access key (see below)
make aws-user             # create the EC2-only IAM user, save profile dbpilot-lab
make check                # versions and AWS identity
make aws-bootstrap-delete # delete the bootstrap key
make key                  # SSH key ~/.ssh/dbpilot-lab (one key for all servers)
make config               # stack, public_key, my_ip, region
make preview              # read it, nothing changes
make up                   # create the servers (type "yes")
make status               # stack, outputs, running instances
make ssh                  # SSH to the control server
make destroy              # delete everything
```

### The one step that is not a command

Create the AWS account at <https://aws.amazon.com> (email, card, phone, free Basic support plan). Then create one **access key** for the root user or an admin user: **Console > your name > Security credentials > Create access key**. You paste it into `make aws-bootstrap`, which uses it once to create a smaller user. Delete it afterwards with `make aws-bootstrap-delete`.

## Make targets

| Command | What it does |
| --- | --- |
| `make setup` | Creates `venv/`, installs `requirements.txt` and `awscli`, installs Pulumi into `.tools`, creates `.aws/` and `.state/`. |
| `make aws-bootstrap` | `aws configure --profile bootstrap` (interactive), then prints who you are. |
| `make aws-user` | Creates IAM user `dbpilot-lab-pulumi` with `AmazonEC2FullAccess`, creates its access key and saves it as profile `dbpilot-lab`. Safe to run again. |
| `make aws-bootstrap-delete` | Deletes the bootstrap access key in AWS and removes the profile from `.aws/`. |
| `make key` | Creates `~/.ssh/dbpilot-lab` (ed25519) if it does not exist. |
| `make config` | Creates stack `dev`, sets `public_key`, `my_ip` (your current IP as `/32`) and `aws:region`. Run it again if your IP changes, then `make up`. |
| `make check` | Prints the Python, AWS CLI and Pulumi versions, the AWS identity and the Pulumi login. |
| `make preview` / `make up` | `pulumi preview` / `pulumi up`. |
| `make status` | `pulumi stack`, `pulumi stack output` and a table of EC2 instances. |
| `make outputs` | `pulumi stack output`. |
| `make ssh` | SSH to `control` as `ubuntu`. |
| `make destroy` | `pulumi destroy`, then lists leftover instances and Elastic IPs (both must be empty). |
| `make clean` | Removes `venv/` and caches. Keeps `.state/` and `.aws/`. |
| `make clean-all` | `destroy`, then `clean`, then removes the stack and `.state/`. |

Options go after the command: `make up AWS_REGION=us-east-1 KEY=~/.ssh/other STACK=dev AWS_PROFILE=dbpilot-lab`. The default region is `ap-southeast-1`.

More settings (not set by default):

```bash
make config                                       # first
pulumi config set instance_type t3.small          # default t3.medium
pulumi config set open_web_to_internet true       # a real domain needs 80 and 443 open for the certificate
```

The `pulumi` and `aws` commands work in this folder only through `make`. To run them by hand, open a shell with the same settings:

```bash
make shell
```

## Check the vCPU limit

Four `t3.medium` use 8 vCPUs, and a new account can have a lower limit. Check it before `make up`, while the bootstrap key still exists:

```bash
./venv/bin/aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A \
  --query 'Quota.Value' --profile bootstrap     # must be 8 or more
./venv/bin/aws service-quotas request-service-quota-increase --service-code ec2 \
  --quota-code L-1216C47A --desired-value 16 --profile bootstrap
```

Needs `AWS_CONFIG_FILE=$PWD/.aws/config AWS_SHARED_CREDENTIALS_FILE=$PWD/.aws/credentials` in front, or use `make shell`. If you see `VcpuLimitExceeded` later, request the increase or use a smaller `instance_type`.

## Connect

```bash
make outputs
make ssh
make ssh-config && ssh -F .ssh_config db1   # a database server (db1, db2, db3)
```

The first time, SSH asks you to trust the fingerprint. Type `yes`.

Give dbpilot the **private** IPs (`db1_private_ip` and so on). Then fix the kernel on each database server ([step 3](../../docs/08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb)) and copy the fingerprints ([step 4](../../docs/08-aws-ec2-testing.md#step-4-get-the-trusted-fingerprints)).

## Prepare the database servers for dbpilot

After `make up`, install dbpilot on `control` and add the servers by following the [root README](../../README.md). These commands do the lab-specific parts. Run them on your Mac, in this folder:

```bash
make ssh-config            # writes .ssh_config: ssh -F .ssh_config control|db1|db2|db3
make servers               # key on control + user dbpilot on db1, db2, db3, then tests READY
./fix-kernel.sh db1        # AWS now gives kernel 7.0; MongoDB needs 6.8. Also db2, db3
```

Plain `ssh -i KEY -J ...` sends the key only to the last server, so the jump host answers `Permission denied (publickey)`. Use `ssh -F .ssh_config db1` instead.

In dbpilot use the user `dbpilot`, the key `/var/lib/dbpilot/.ssh/dbpilot_lab` and the **private** IPs from `make outputs`. Read each fingerprint from AWS:

```bash
make shell
aws ec2 get-console-output --instance-id $(pulumi stack output db1_id) --latest --output text | grep -A6 'SSH HOST KEY FINGERPRINTS' | grep -i ed25519
```

If SSH to `control` times out, your own IP changed and the firewall allows only the old one: run `make config`, then `make up`.

## Delete it

```bash
make destroy              # type "yes"; both leftover lists must be empty
make clean-all            # optional: also removes venv, the stack and .state
```

To remove the Pulumi IAM user too, run this with an admin profile (not with the user you are deleting):

```bash
for k in $(aws iam list-access-keys --user-name dbpilot-lab-pulumi --query 'AccessKeyMetadata[].AccessKeyId' --output text); do
  aws iam delete-access-key --user-name dbpilot-lab-pulumi --access-key-id "$k"; done
aws iam detach-user-policy --user-name dbpilot-lab-pulumi --policy-arn arn:aws:iam::aws:policy/AmazonEC2FullAccess
aws iam delete-user --user-name dbpilot-lab-pulumi
```

Do not delete `.state/` while servers exist. Without it Pulumi cannot destroy them, and you must delete them by hand in the AWS console.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `unable to open state directory ... .state` | `make state` (also done by `make setup`, `config`, `check`, `preview`). |
| `The config profile (dbpilot-lab) could not be found` | Run `make aws-bootstrap`, then `make aws-user`. |
| `The config profile (bootstrap) could not be found` | You already deleted it. Run `make aws-bootstrap` again if you need it. |
| `InvalidClientTokenId` / `no valid credential sources` | `make check`. Redo `make aws-bootstrap aws-user`. |
| `UnauthorizedOperation` | `aws iam list-attached-user-policies --user-name dbpilot-lab-pulumi` must show `AmazonEC2FullAccess`. |
| `VcpuLimitExceeded` | See "Check the vCPU limit". |
| `missing required configuration variable` | `make config` |
| `passphrase must be set` | The Makefile sets an empty one. Using `pulumi` by hand? Use `make shell`. |
| SSH times out | Your IP changed. `make config`, then `make up`. |
| `Permission denied (publickey)` | Use the user `ubuntu` and `-i ~/.ssh/dbpilot-lab` (`make ssh` does both). |
| `make: pulumi: No such file` | `make setup` |
