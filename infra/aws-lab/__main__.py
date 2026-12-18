import pulumi
import pulumi_aws as aws

config = pulumi.Config()
if config.get("public_key") and not config.get("control_public_key"):
    raise Exception("This lab now uses two SSH keys. Run: make key config")
# Two keys. One opens control, the other opens db1, db2 and db3 (and lets dbpilot on control in).
control_public_key = config.require("control_public_key")  # ~/.ssh/dbpilot-control.pub
db_public_key = config.require("db_public_key")  # ~/.ssh/dbpilot-db.pub
my_ip = config.require("my_ip")  # for example 203.0.113.7/32
instance_type = config.get("instance_type") or "t3.medium"
open_web = config.get_bool("open_web_to_internet") or False  # Caddy needs 80 and 443 from the internet
open_mongo = config.get_bool("open_mongo_to_my_ip") or False  # mongosh from your computer to the databases

if my_ip.endswith("/0") or not my_ip.endswith("/32"):
    raise Exception("my_ip must be one address like 203.0.113.7/32, never 0.0.0.0/0")
for name, key in (("control_public_key", control_public_key), ("db_public_key", db_public_key)):
    if not key.startswith("ssh-ed25519 ") or "\n" in key:
        raise Exception(f"{name} must be the one ssh-ed25519 line from the .pub file")
if control_public_key.split()[1] == db_public_key.split()[1]:
    raise Exception("control_public_key and db_public_key must be two different keys")

web_cidr = "0.0.0.0/0" if open_web else my_ip
region = aws.get_region().region

# 1. VPC, internet gateway and route table
vpc = aws.ec2.Vpc(
    "lab-vpc",
    cidr_block="10.0.0.0/16",
    enable_dns_hostnames=True,
    enable_dns_support=True,
    tags={"Name": "dbpilot-lab"},
)
igw = aws.ec2.InternetGateway("lab-igw", vpc_id=vpc.id, tags={"Name": "dbpilot-lab"})
route_table = aws.ec2.RouteTable(
    "lab-rt",
    vpc_id=vpc.id,
    routes=[aws.ec2.RouteTableRouteArgs(cidr_block="0.0.0.0/0", gateway_id=igw.id)],
    tags={"Name": "dbpilot-lab"},
)

# 2. Security groups. Nothing opens SSH or MongoDB to the internet.
sg_control = aws.ec2.SecurityGroup("sg-control", name="dbpilot-lab-control", vpc_id=vpc.id, description="dbpilot control", tags={"Name": "sg-control"})
sg_db = aws.ec2.SecurityGroup("sg-db", name="dbpilot-lab-db", vpc_id=vpc.id, description="dbpilot databases", tags={"Name": "sg-db"})


def allow(name, group, port, cidr=None, source=None):
    aws.vpc.SecurityGroupIngressRule(
        name,
        security_group_id=group.id,
        ip_protocol="tcp",
        from_port=port,
        to_port=port,
        cidr_ipv4=cidr,
        referenced_security_group_id=source.id if source else None,
    )


allow("control-ssh", sg_control, 22, cidr=my_ip)
allow("control-http", sg_control, 80, cidr=web_cidr)
allow("control-https", sg_control, 443, cidr=web_cidr)
allow("control-https-from-db", sg_control, 443, source=sg_db)
allow("db-ssh-from-control", sg_db, 22, source=sg_control)
allow("db-mongo-from-control", sg_db, 27017, source=sg_control)
allow("db-mongo-between-db", sg_db, 27017, source=sg_db)
if open_mongo:
    allow("db-mongo-from-my-ip", sg_db, 27017, cidr=my_ip)
for name, group in (("control", sg_control), ("db", sg_db)):
    aws.vpc.SecurityGroupEgressRule(f"{name}-out", security_group_id=group.id, ip_protocol="-1", cidr_ipv4="0.0.0.0/0")

# 3. Ubuntu 24.04 x86_64 from Canonical, found for any region
ami = aws.ec2.get_ami(
    owners=["099720109477"],
    most_recent=True,
    filters=[
        aws.ec2.GetAmiFilterArgs(name="name", values=["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]),
        aws.ec2.GetAmiFilterArgs(name="virtualization-type", values=["hvm"]),
    ],
)

# 4. Two SSH keys: one for control, one for the three database servers
control_key = aws.ec2.KeyPair("control-key", key_name="dbpilot-lab-control", public_key=control_public_key)
db_key = aws.ec2.KeyPair("db-key", key_name="dbpilot-lab-db", public_key=db_public_key)

# At first boot each database server gets the user dbpilot, opened by the database key, with full
# sudo in /etc/sudoers.d/dbpilot-lab. That is README step 4.3. dbpilot deletes that file once the
# database is ready, and the user can then run only dbpilot's own helper.
db_user_data = f"""#cloud-config
users:
  - default
  - name: dbpilot
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - {db_public_key}
write_files:
  - path: /etc/sudoers.d/dbpilot-lab
    owner: root:root
    permissions: "0440"
    content: |
      dbpilot ALL=(ALL) NOPASSWD:ALL
"""

# 5. Four servers, each in its own subnet and zone
servers_config = [
    {"name": "control", "cidr": "10.0.1.0/24", "az": f"{region}a", "sg": sg_control, "key": control_key, "user_data": None},
    {"name": "db1", "cidr": "10.0.2.0/24", "az": f"{region}b", "sg": sg_db, "key": db_key, "user_data": db_user_data},
    {"name": "db2", "cidr": "10.0.3.0/24", "az": f"{region}c", "sg": sg_db, "key": db_key, "user_data": db_user_data},
    {"name": "db3", "cidr": "10.0.4.0/24", "az": f"{region}a", "sg": sg_db, "key": db_key, "user_data": db_user_data},
]

for config_item in servers_config:
    name = config_item["name"]
    subnet = aws.ec2.Subnet(
        f"{name}-subnet",
        vpc_id=vpc.id,
        cidr_block=config_item["cidr"],
        availability_zone=config_item["az"],
        map_public_ip_on_launch=True,
        tags={"Name": name},
    )
    aws.ec2.RouteTableAssociation(f"{name}-rta", subnet_id=subnet.id, route_table_id=route_table.id)

    instance = aws.ec2.Instance(
        name,
        ami=ami.id,
        instance_type=instance_type,
        subnet_id=subnet.id,
        vpc_security_group_ids=[config_item["sg"].id],
        key_name=config_item["key"].key_name,
        user_data=config_item["user_data"],
        user_data_replace_on_change=True,
        associate_public_ip_address=True,
        metadata_options=aws.ec2.InstanceMetadataOptionsArgs(http_tokens="required"),
        root_block_device=aws.ec2.InstanceRootBlockDeviceArgs(volume_type="gp3", volume_size=40, encrypted=True),
        tags={"Name": name},
    )

    if name == "control":
        # A normal public address changes after stop and start. This one stays.
        eip = aws.ec2.Eip("control-eip", instance=instance.id, domain="vpc", tags={"Name": "control"})
        pulumi.export("control_public_ip", eip.public_ip)
    else:
        pulumi.export(f"{name}_public_ip", instance.public_ip)
    pulumi.export(f"{name}_id", instance.id)
    pulumi.export(f"{name}_private_ip", instance.private_ip)  # give dbpilot this address
