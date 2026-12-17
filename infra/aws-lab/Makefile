.PHONY: fingerprints-ssh fingerprints my-ip servers ssh-config set open-web aws-use-bootstrap aws-import creds shell help setup install-pulumi state aws-bootstrap aws-user aws-bootstrap-delete key config check preview up status outputs ssh destroy clean clean-all

# Everything stays inside this project: venv/, ../../.tools/pulumi, .aws/, .state/
HERE        := $(CURDIR)
export PATH := $(HERE)/venv/bin:$(HERE)/../../.tools/pulumi/bin:$(PATH)
export AWS_CONFIG_FILE             := $(HERE)/.aws/config
export AWS_SHARED_CREDENTIALS_FILE := $(HERE)/.aws/credentials
export AWS_PROFILE                 ?= dbpilot-lab
export AWS_REGION                  ?= ap-southeast-1
export PULUMI_CONFIG_PASSPHRASE    ?=
export PULUMI_BACKEND_URL          := file://$(HERE)/.state

PULUMI := $(HERE)/../../.tools/pulumi/bin/pulumi
AWS    := $(HERE)/venv/bin/aws

STACK ?= dev
FROM  ?= default
KEY   ?= $(HOME)/.ssh/dbpilot-lab

help:
	@echo "======================================================================"
	@echo " dbpilot AWS lab (Pulumi) - run from infra/aws-lab"
	@echo "======================================================================"
	@echo " make setup           - venv, Python packages, AWS CLI, Pulumi"
	@echo " make aws-bootstrap   - log in with your root/admin access key (interactive)"
	@echo " make aws-import      - copy your ~/.aws [default] profile into the project as bootstrap"
	@echo " make aws-use-bootstrap - no IAM rights? use the bootstrap key as profile dbpilot-lab"
	@echo " make aws-user        - create the EC2-only IAM user, save profile dbpilot-lab"
	@echo " make aws-bootstrap-delete - delete the bootstrap key"
	@echo " make key             - create the one SSH key (skipped if it exists)"
	@echo " make config          - create the stack and set public_key, my_ip, region"
	@echo " make check           - show versions and the AWS identity"
	@echo " make open-web        - open 80 and 443 to the internet (then make up)"
	@echo " make set K=.. V=..  - pulumi config set"
	@echo " make preview         - pulumi preview (changes nothing)"
	@echo " make up              - pulumi up (creates the 4 servers, costs money)"
	@echo " make status          - stack, outputs and running instances"
	@echo " make shell           - shell with PATH, AWS_* and PULUMI_* set for this folder"
	@echo " make servers         - create the key on control and open db1, db2, db3 with it"
	@echo " make fingerprints   - the real SSH fingerprints of db1, db2, db3 from the AWS log"
	@echo " make fingerprints-ssh - the same, read over SSH (when the AWS log has rolled over)"
	@echo " make my-ip           - SSH timed out? allow your current IP (one rule changes)"
	@echo " make ssh             - SSH to the control server"
	@echo " make destroy         - destroy all AWS resources (stops billing)"
	@echo " make clean           - remove venv, caches (not .state, not .aws)"
	@echo " make clean-all       - destroy AWS resources, then clean, then remove .state"
	@echo " Options: STACK=dev KEY=~/.ssh/dbpilot-lab AWS_PROFILE=dbpilot-lab AWS_REGION=..."
	@echo "======================================================================"

setup: venv/bin/pip install-pulumi
	@./venv/bin/pip install -q -r requirements.txt awscli
	@mkdir -p .aws && chmod 700 .aws
	@mkdir -p .state
	@echo "--> Done. Next: make aws-bootstrap aws-user key config"

venv/bin/pip:
	@python3 -m venv venv

install-pulumi:
	@if [ ! -x ../../.tools/pulumi/bin/pulumi ]; then \
		echo "--> Installing Pulumi into ../../.tools/pulumi"; \
		curl -fsSL https://get.pulumi.com | sh -s -- --install-root "$(HERE)/../../.tools/pulumi" --no-edit-path; \
	fi

state:
	@mkdir -p .state

# Stop early with a clear message when the AWS profile is missing
creds:
	@$(AWS) sts get-caller-identity --query Arn --output text >/dev/null 2>&1 || { echo "ERROR: the AWS key of profile $(AWS_PROFILE) is missing or expired (keys of a lab session rotate)."; echo "Get your current key, then run: make aws-bootstrap aws-use-bootstrap   (or aws-user if your account may create IAM users)"; exit 1; }

# 1) Log in with your bootstrap key (root or admin user), interactive
aws-bootstrap:
	@mkdir -p .aws && chmod 700 .aws
	@$(AWS) configure --profile bootstrap
	@AWS_PROFILE=bootstrap $(AWS) sts get-caller-identity

# Alternative to aws-bootstrap: copy the [default] profile you made with a plain
# "aws configure" (in ~/.aws) into this project as profile "bootstrap"
aws-import:
	@mkdir -p .aws && chmod 700 .aws
	@ID=$$(AWS_CONFIG_FILE=$(HOME)/.aws/config AWS_SHARED_CREDENTIALS_FILE=$(HOME)/.aws/credentials $(AWS) configure get aws_access_key_id --profile $(FROM)) || { echo "ERROR: no profile $(FROM) in ~/.aws. Run: make aws-bootstrap"; exit 1; }; \
	SECRET=$$(AWS_CONFIG_FILE=$(HOME)/.aws/config AWS_SHARED_CREDENTIALS_FILE=$(HOME)/.aws/credentials $(AWS) configure get aws_secret_access_key --profile $(FROM)); \
	$(AWS) configure set aws_access_key_id "$$ID" --profile bootstrap; \
	$(AWS) configure set aws_secret_access_key "$$SECRET" --profile bootstrap; \
	$(AWS) configure set region $(AWS_REGION) --profile bootstrap; \
	$(AWS) configure set output json --profile bootstrap
	@AWS_PROFILE=bootstrap $(AWS) sts get-caller-identity

# 2) Create the small EC2-only IAM user and save its key as profile dbpilot-lab
aws-user:
	@$(AWS) iam get-user --user-name dbpilot-lab-pulumi --profile bootstrap >/dev/null 2>&1 \
		|| $(AWS) iam create-user --user-name dbpilot-lab-pulumi --profile bootstrap \
		|| { echo ""; echo "--> Your organization does not allow creating IAM users. Run this instead: make aws-use-bootstrap"; exit 1; }
	@$(AWS) iam attach-user-policy --user-name dbpilot-lab-pulumi \
		--policy-arn arn:aws:iam::aws:policy/AmazonEC2FullAccess --profile bootstrap
	@if $(AWS) configure get aws_access_key_id --profile dbpilot-lab >/dev/null 2>&1; then \
		echo "--> Profile dbpilot-lab already has a key, not creating another"; \
	else \
		KEYS=$$($(AWS) iam create-access-key --user-name dbpilot-lab-pulumi --profile bootstrap \
			--query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text) || exit 1; \
		aws configure set aws_access_key_id "$$(echo $$KEYS | cut -d' ' -f1)" --profile dbpilot-lab; \
		aws configure set aws_secret_access_key "$$(echo $$KEYS | cut -d' ' -f2)" --profile dbpilot-lab; \
		$(AWS) configure set region $(AWS_REGION) --profile dbpilot-lab; \
		$(AWS) configure set output json --profile dbpilot-lab; \
	fi
	@$(AWS) sts get-caller-identity --profile dbpilot-lab

# Use when your organisation blocks iam:CreateUser: run Pulumi with the bootstrap
# user's own key (it needs EC2 and VPC rights) as profile dbpilot-lab
aws-use-bootstrap:
	@ID=$$($(AWS) configure get aws_access_key_id --profile bootstrap) || { echo "ERROR: no bootstrap profile. Run: make aws-import"; exit 1; }; \
	SECRET=$$($(AWS) configure get aws_secret_access_key --profile bootstrap); \
	$(AWS) configure set aws_access_key_id "$$ID" --profile dbpilot-lab; \
	$(AWS) configure set aws_secret_access_key "$$SECRET" --profile dbpilot-lab; \
	$(AWS) configure set region $(AWS_REGION) --profile dbpilot-lab; \
	$(AWS) configure set output json --profile dbpilot-lab
	@$(AWS) sts get-caller-identity --profile dbpilot-lab

# 3) Delete the bootstrap key from AWS and from .aws/ (run after aws-user works)
aws-bootstrap-delete:
	@ID=$$($(AWS) configure get aws_access_key_id --profile bootstrap) && \
		$(AWS) iam delete-access-key --access-key-id "$$ID" --profile bootstrap
	@sed -i.bak '/^\[bootstrap\]/,/^$$/d' .aws/credentials && rm -f .aws/credentials.bak
	@sed -i.bak '/^\[profile bootstrap\]/,/^$$/d' .aws/config && rm -f .aws/config.bak
	@echo "--> Bootstrap key deleted. Remaining profiles:"
	@$(AWS) configure list-profiles

key:
	@if [ -f "$(KEY)" ]; then echo "--> $(KEY) already exists"; \
	else ssh-keygen -t ed25519 -f "$(KEY)" -C dbpilot-lab -N "" && echo "--> Created $(KEY)"; fi

config: state
	@$(PULUMI) stack select $(STACK) 2>/dev/null || $(PULUMI) stack init $(STACK)
	@$(PULUMI) config set public_key "$$(cat $(KEY).pub)"
	@$(PULUMI) config set my_ip "$$(curl -s https://checkip.amazonaws.com)/32"
	@$(PULUMI) config set aws:region $(AWS_REGION)
	@$(PULUMI) config

# SSH timed out? Your IP changed. Allow the current one, then confirm the one-rule change
my-ip: state creds
	@$(PULUMI) stack select $(STACK)
	@$(PULUMI) config set my_ip "$$(curl -4 -s https://checkip.amazonaws.com)/32"
	@$(PULUMI) up

# make set K=open_web_to_internet V=true
set: state
	@test -n "$(K)" -a -n "$(V)" || { echo "Use: make set K=<name> V=<value>"; exit 1; }
	@$(PULUMI) stack select $(STACK)
	@$(PULUMI) config set $(K) $(V)

# Open ports 80 and 443 to the internet (a real domain needs it for the certificate)
open-web:
	@$(MAKE) --no-print-directory set K=open_web_to_internet V=true

check: state
	@python3 --version
	@$(AWS) --version
	@$(PULUMI) version
	@$(AWS) sts get-caller-identity
	@$(PULUMI) whoami -v

preview: state creds
	@$(PULUMI) stack select $(STACK)
	@$(PULUMI) preview

up: state creds
	@$(PULUMI) stack select $(STACK)
	@$(PULUMI) up

status: state creds
	@$(PULUMI) stack select $(STACK)
	@$(PULUMI) stack
	@$(PULUMI) stack output
	@$(AWS) ec2 describe-instances --filters "Name=instance-state-name,Values=pending,running,stopped" \
		--query 'Reservations[].Instances[].[Tags[?Key==`Name`]|[0].Value,InstanceType,State.Name,PrivateIpAddress,PublicIpAddress]' \
		--output table

outputs:
	@$(PULUMI) stack output

# A shell with PATH, AWS_* and PULUMI_* already set for this folder
shell: state
	@echo "--> Shell with the lab settings. Type exit to leave."
	@$${SHELL:-/bin/bash}

# Writes .ssh_config so that "ssh -F .ssh_config db1" jumps through control with the lab key
ssh-config:
	@printf '%s\n' \
	  "Host *" "  User ubuntu" "  IdentityFile $(KEY)" "  IdentitiesOnly yes" "  StrictHostKeyChecking accept-new" "" \
	  "Host control" "  HostName $$($(PULUMI) stack output control_public_ip)" "" > .ssh_config
	@for n in db1 db2 db3; do printf '%s\n' "Host $$n" "  HostName $$($(PULUMI) stack output $${n}_private_ip)" "  ProxyJump control" "" >> .ssh_config; done
	@echo "--> Wrote .ssh_config. Use: ssh -F .ssh_config control|db1|db2|db3"

# The real SSH fingerprints of db1, db2, db3 from the AWS boot log (a trusted source)
fingerprints: creds
	@$(PULUMI) stack select $(STACK)
	@for n in db1 db2 db3; do \
		echo "== $$n"; \
		OUT=$$($(AWS) ec2 get-console-output --instance-id $$($(PULUMI) stack output $${n}_id) --latest --output text | grep -A6 'SSH HOST KEY FINGERPRINTS' | grep -i ed25519); \
		if [ -n "$$OUT" ]; then echo "$$OUT"; else echo "(not in the AWS log any more. Run: make fingerprints-ssh)"; fi; \
	done

# Fallback when the AWS log no longer has them: ask each server over SSH (needs make ssh-config)
fingerprints-ssh:
	@for n in db1 db2 db3; do echo "== $$n"; ssh -n -F .ssh_config $$n 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'; done

# One key on control opens db1, db2 and db3 as user dbpilot (needs make ssh-config first)
servers: ssh-config
	@./prepare-servers.sh

ssh:
	@ssh -i "$(KEY)" ubuntu@$$($(PULUMI) stack output control_public_ip)

# Destroy AWS resources to stop billing, then check nothing is left
destroy: state creds
	@echo "--> Destroying AWS resources..."
	@$(PULUMI) stack select $(STACK)
	@$(PULUMI) destroy
	@echo "--> Left over instances (must be empty):"
	@$(AWS) ec2 describe-instances --filters "Name=instance-state-name,Values=pending,running,stopped" \
		--query 'Reservations[].Instances[].InstanceId' --output text
	@echo "--> Left over Elastic IPs (must be empty):"
	@$(AWS) ec2 describe-addresses --query 'Addresses[].PublicIp' --output text

# Remove local venv and caches. Keeps .state (needed to destroy) and .aws (credentials).
clean:
	@echo "--> Removing venv..."
	@rm -rf venv
	@echo "--> Removing __pycache__..."
	@find . -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
	@echo "Done."

# Destroy first, then remove everything local, including the stack state
clean-all: destroy clean
	@echo "--> Removing local Pulumi state..."
	@$(PULUMI) stack rm $(STACK) --yes 2>/dev/null || true
	@rm -rf .state
	@echo "All AWS resources destroyed and local files cleaned."
