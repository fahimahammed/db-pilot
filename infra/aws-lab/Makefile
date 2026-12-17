.PHONY: shell help setup install-pulumi state aws-bootstrap aws-user aws-bootstrap-delete key config check preview up status outputs ssh destroy clean clean-all

# Everything stays inside this project: venv/, ../../.tools/pulumi, .aws/, .state/
HERE        := $(CURDIR)
export PATH := $(HERE)/venv/bin:$(HERE)/../../.tools/pulumi/bin:$(PATH)
export AWS_CONFIG_FILE             := $(HERE)/.aws/config
export AWS_SHARED_CREDENTIALS_FILE := $(HERE)/.aws/credentials
export AWS_PROFILE                 ?= dbpilot-lab
export AWS_REGION                  ?= ap-southeast-1
export PULUMI_CONFIG_PASSPHRASE    ?=
export PULUMI_BACKEND_URL          := file://$(HERE)/.state

STACK ?= dev
KEY   ?= $(HOME)/.ssh/dbpilot-lab

help:
	@echo "======================================================================"
	@echo " dbpilot AWS lab (Pulumi) - run from infra/aws-lab"
	@echo "======================================================================"
	@echo " make setup           - venv, Python packages, AWS CLI, Pulumi"
	@echo " make aws-bootstrap   - log in with your root/admin access key (interactive)"
	@echo " make aws-user        - create the EC2-only IAM user, save profile dbpilot-lab"
	@echo " make aws-bootstrap-delete - delete the bootstrap key"
	@echo " make key             - create the one SSH key (skipped if it exists)"
	@echo " make config          - create the stack and set public_key, my_ip, region"
	@echo " make check           - show versions and the AWS identity"
	@echo " make preview         - pulumi preview (changes nothing)"
	@echo " make up              - pulumi up (creates the 4 servers, costs money)"
	@echo " make status          - stack, outputs and running instances"
	@echo " make shell           - shell with PATH, AWS_* and PULUMI_* set for this folder"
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

# 1) Log in with your bootstrap key (root or admin user), interactive
aws-bootstrap:
	@mkdir -p .aws && chmod 700 .aws
	@aws configure --profile bootstrap
	@AWS_PROFILE=bootstrap aws sts get-caller-identity

# 2) Create the small EC2-only IAM user and save its key as profile dbpilot-lab
aws-user:
	@aws iam get-user --user-name dbpilot-lab-pulumi --profile bootstrap >/dev/null 2>&1 \
		|| aws iam create-user --user-name dbpilot-lab-pulumi --profile bootstrap
	@aws iam attach-user-policy --user-name dbpilot-lab-pulumi \
		--policy-arn arn:aws:iam::aws:policy/AmazonEC2FullAccess --profile bootstrap
	@if aws configure get aws_access_key_id --profile dbpilot-lab >/dev/null 2>&1; then \
		echo "--> Profile dbpilot-lab already has a key, not creating another"; \
	else \
		KEYS=$$(aws iam create-access-key --user-name dbpilot-lab-pulumi --profile bootstrap \
			--query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text) || exit 1; \
		aws configure set aws_access_key_id "$$(echo $$KEYS | cut -d' ' -f1)" --profile dbpilot-lab; \
		aws configure set aws_secret_access_key "$$(echo $$KEYS | cut -d' ' -f2)" --profile dbpilot-lab; \
		aws configure set region $(AWS_REGION) --profile dbpilot-lab; \
		aws configure set output json --profile dbpilot-lab; \
	fi
	@aws sts get-caller-identity --profile dbpilot-lab

# 3) Delete the bootstrap key from AWS and from .aws/ (run after aws-user works)
aws-bootstrap-delete:
	@ID=$$(aws configure get aws_access_key_id --profile bootstrap) && \
		aws iam delete-access-key --access-key-id "$$ID" --profile bootstrap
	@sed -i.bak '/^\[bootstrap\]/,/^$$/d' .aws/credentials && rm -f .aws/credentials.bak
	@sed -i.bak '/^\[profile bootstrap\]/,/^$$/d' .aws/config && rm -f .aws/config.bak
	@echo "--> Bootstrap key deleted. Remaining profiles:"
	@aws configure list-profiles

key:
	@if [ -f "$(KEY)" ]; then echo "--> $(KEY) already exists"; \
	else ssh-keygen -t ed25519 -f "$(KEY)" -C dbpilot-lab -N "" && echo "--> Created $(KEY)"; fi

config: state
	@pulumi stack select $(STACK) 2>/dev/null || pulumi stack init $(STACK)
	@pulumi config set public_key "$$(cat $(KEY).pub)"
	@pulumi config set my_ip "$$(curl -s https://checkip.amazonaws.com)/32"
	@pulumi config set aws:region $(AWS_REGION)
	@pulumi config

check: state
	@python3 --version
	@aws --version
	@pulumi version
	@aws sts get-caller-identity
	@pulumi whoami -v

preview: state
	@pulumi stack select $(STACK)
	@pulumi preview

up:
	@pulumi stack select $(STACK)
	@pulumi up

status:
	@pulumi stack select $(STACK)
	@pulumi stack
	@pulumi stack output
	@aws ec2 describe-instances --filters "Name=instance-state-name,Values=pending,running,stopped" \
		--query 'Reservations[].Instances[].[Tags[?Key==`Name`]|[0].Value,InstanceType,State.Name,PrivateIpAddress,PublicIpAddress]' \
		--output table

outputs:
	@pulumi stack output

# A shell with PATH, AWS_* and PULUMI_* already set for this folder
shell: state
	@echo "--> Shell with the lab settings. Type exit to leave."
	@$${SHELL:-/bin/bash}

ssh:
	@ssh -i "$(KEY)" ubuntu@$$(pulumi stack output control_public_ip)

# Destroy AWS resources to stop billing, then check nothing is left
destroy:
	@echo "--> Destroying AWS resources..."
	@pulumi stack select $(STACK)
	@pulumi destroy
	@echo "--> Left over instances (must be empty):"
	@aws ec2 describe-instances --filters "Name=instance-state-name,Values=pending,running,stopped" \
		--query 'Reservations[].Instances[].InstanceId' --output text
	@echo "--> Left over Elastic IPs (must be empty):"
	@aws ec2 describe-addresses --query 'Addresses[].PublicIp' --output text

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
	@pulumi stack rm $(STACK) --yes 2>/dev/null || true
	@rm -rf .state
	@echo "All AWS resources destroyed and local files cleaned."
