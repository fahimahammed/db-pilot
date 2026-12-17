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

## Run it

Everything stays in this folder.

```bash
cd infra/aws-lab
python3 -m venv venv && ./venv/bin/pip install -r requirements.txt

# The Pulumi program, in the project's .tools folder
curl -fsSL https://get.pulumi.com | sh -s -- --install-root "$PWD/../../.tools/pulumi" --no-edit-path
export PATH="$PWD/../../.tools/pulumi/bin:$PATH"

ssh-keygen -t ed25519 -f ~/.ssh/dbpilot-lab -C dbpilot-lab     # the one key

export PULUMI_CONFIG_PASSPHRASE=""
pulumi login "file://$PWD/.state"                              # state stays on your computer
pulumi stack init dev
pulumi config set public_key "$(cat ~/.ssh/dbpilot-lab.pub)"
pulumi config set my_ip "$(curl -s https://checkip.amazonaws.com)/32"
# pulumi config set open_web_to_internet true     # a real domain needs 80 and 443 open for the certificate
# pulumi config set instance_type t3.medium
# pulumi config set aws:region ap-southeast-1     # default is in Pulumi.dev.yaml

pulumi preview
pulumi up
```

You need AWS credentials in the shell (`AWS_PROFILE` or `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`).

## Connect

```bash
pulumi stack output
ssh -i ~/.ssh/dbpilot-lab ubuntu@$(pulumi stack output control_public_ip)
ssh -J ubuntu@<CONTROL_PUBLIC_IP> ubuntu@<DB_PRIVATE_IP>       # a database server
```

Give dbpilot the **private** IPs (`db1_private_ip` and so on). Then fix the kernel on each database server ([step 3](../../docs/08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb)) and copy the fingerprints ([step 4](../../docs/08-aws-ec2-testing.md#step-4-get-the-trusted-fingerprint)).

## Delete it

The servers cost money while they run.

```bash
pulumi destroy
pulumi stack rm dev
```
