> This page location: /docs.md > /docs/management.md > /docs/manual/administration/replica-set-deployment.md

> For the complete MongoDB documentation index, see www.mongodb.com/docs/llms.txt

# Add an Arbiter to a Self-Managed Replica Set

In some circumstances (such as you have a primary and a secondary but cost constraints prohibit adding another secondary), you may choose to add a [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance to a replica set as an [arbiter](https://www.mongodb.com/docs/manual/core/replica-set-arbiter.md#std-label-replica-set-arbiter-configuration) to vote in elections.

Arbiters are [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instances that are part of a [replica set](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set) but do not hold data (i.e. do not provide data redundancy). They can, however, participate in [elections.](https://www.mongodb.com/docs/manual/core/replica-set-elections.md#std-label-replica-set-elections)

Arbiters have minimal resource requirements and do not require dedicated hardware. You can deploy an arbiter on an application server or a monitoring host.

**Important:**

Do not run an arbiter on systems that also host the primary or the secondary members of the replica set.

**Warning:**

Avoid deploying more than one [arbiter](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-arbiter) in a [replica set](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set). See [Concerns with Multiple Arbiters.](https://www.mongodb.com/docs/manual/core/replica-set-arbiter.md#std-label-rollbacks-multi-arbiters)

To add an arbiter to an existing replica set:

- Typically, if there are two or fewer data-bearing members in the replica set, you might need to first set the [cluster wide write concern](https://www.mongodb.com/docs/manual/reference/command/setdefaultrwconcern.md#std-label-set_global_default_write_concern) for the replica set.

- See [cluster wide write concern](https://www.mongodb.com/docs/manual/reference/command/setdefaultrwconcern.md#std-label-set_global_default_write_concern) for more information on why you might need to set the cluster wide write concern.

You do not need to change the cluster wide write concern before starting a new replica set with an arbiter.

**See also:**

[Default write concern formula](https://www.mongodb.com/docs/manual/reference/mongodb-defaults.md#std-label-default-wc-formula)

## Primary-Secondary-Arbiter Replica Sets

If you are using a three-member primary-secondary-arbiter (PSA) architecture, consider the following:

- The write concern [`"majority"`](https://www.mongodb.com/docs/manual/reference/write-concern.md#mongodb-writeconcern-writeconcern.-majority-) can cause performance issues if a secondary is unavailable or lagging. For advice on how to mitigate these issues, see [Mitigate Performance Issues in Self-Managed PSA Replica Sets.](https://www.mongodb.com/docs/manual/tutorial/mitigate-psa-performance-issues.md#std-label-performance-issues-psa)

- If you are using a global default [`"majority"`](https://www.mongodb.com/docs/manual/reference/read-concern-majority.md#mongodb-readconcern-readconcern.-majority-) and the write concern is less than the size of the majority, your queries may return stale (not fully replicated) data.

### Arbiter

An arbiter does not store data, but until the arbiter's [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) process is added to the replica set, the arbiter will act like any other [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) process and start up with a set of data files and with a full-sized [journal.](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-journal)

### IP Binding

**Warning:**

Before you bind your instance to a publicly-accessible IP address, you must secure your cluster from unauthorized access. For a complete list of security recommendations, see [Security Checklist for Self-Managed Deployments](https://www.mongodb.com/docs/manual/administration/security-checklist.md#std-label-security-checklist). At minimum, consider [enabling authentication](https://www.mongodb.com/docs/manual/administration/security-checklist.md#std-label-checklist-auth) and [hardening network infrastructure.](https://www.mongodb.com/docs/manual/core/security-hardening.md#std-label-network-config-hardening)

MongoDB binaries, [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) and [`mongos`](https://www.mongodb.com/docs/manual/reference/program/mongos.md#mongodb-binary-bin.mongos), bind to localhost by default. If the [`net.ipv6`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-net.ipv6) configuration file setting or the `--ipv6` command line option is set for the binary, the binary additionally binds to the localhost IPv6 address.

By default [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) and [`mongos`](https://www.mongodb.com/docs/manual/reference/program/mongos.md#mongodb-binary-bin.mongos) that are bound to localhost only accept connections from clients that are running on the same computer. This binding behavior includes [`mongosh`](https://www.mongodb.com/docs/mongodb-shell.md#mongodb-binary-bin.mongosh) and other members of your replica set or sharded cluster. Remote clients cannot connect to binaries that are bound only to localhost.

To override the default binding and bind to other IP addresses, use the [`net.bindIp`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-net.bindIp) configuration file setting or the `--bind_ip` command-line option to specify a list of hostnames or IP addresses.

**Warning:**

Starting in MongDB 5.0, [split horizon DNS](https://en.wikipedia.org/wiki/Split-horizon_DNS) nodes that are only configured with an IP address fail startup validation and report an error. See [`disableSplitHorizonIPCheck`.](https://www.mongodb.com/docs/manual/reference/parameters.md#mongodb-parameter-param.disableSplitHorizonIPCheck)

For example, the following [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance binds to both the localhost and the hostname `My-Example-Associated-Hostname`, which is associated with the IP address `198.51.100.1`:

```none
mongod --bind_ip localhost,My-Example-Associated-Hostname
```

In order to connect to this instance, remote clients must specify the hostname  or its associated IP address `198.51.100.1`:

```none
mongosh --host My-Example-Associated-Hostname

mongosh --host 198.51.100.1
```

**Important:**

To avoid configuration updates due to IP address changes, use DNS hostnames instead of IP addresses. It is particularly important to use a DNS hostname instead of an IP address when configuring replica set members or sharded cluster members.

Use hostnames instead of IP addresses to configure clusters across a split network horizon. Starting in MongoDB 5.0, nodes that are only configured with an IP address fail startup validation and do not start.

## Add an Arbiter

**Warning:**

Avoid deploying more than one [arbiter](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-arbiter) in a [replica set](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set). See [Concerns with Multiple Arbiters.](https://www.mongodb.com/docs/manual/core/replica-set-arbiter.md#std-label-rollbacks-multi-arbiters)

To add an arbiter to an existing replica set:

- Typically, if there are two or fewer data-bearing members in the replica set, you might need to first set the [cluster wide write concern](https://www.mongodb.com/docs/manual/reference/command/setdefaultrwconcern.md#std-label-set_global_default_write_concern) for the replica set.

- See [cluster wide write concern](https://www.mongodb.com/docs/manual/reference/command/setdefaultrwconcern.md#std-label-set_global_default_write_concern) for more information on why you might need to set the cluster wide write concern.

You do not need to change the cluster wide write concern before starting a new replica set with an arbiter.

**See also:**

[Default write concern formula](https://www.mongodb.com/docs/manual/reference/mongodb-defaults.md#std-label-default-wc-formula)

**Important:**

To avoid configuration updates due to IP address changes, use DNS hostnames instead of IP addresses. It is particularly important to use a DNS hostname instead of an IP address when configuring replica set members or sharded cluster members.

Use hostnames instead of IP addresses to configure clusters across a split network horizon. Starting in MongoDB 5.0, nodes that are only configured with an IP address fail startup validation and do not start.

1. Create a data directory (e.g. [`storage.dbPath`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-storage.dbPath)) for the arbiter. The [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance uses the directory for configuration data. The directory *will not* hold the data set. For example, create the `/var/lib/mongodb/arb` directory:

   ```bash
   mkdir /var/lib/mongodb/arb
   ```

2. Start the arbiter, specifying the data directory and the name of the replica set to join. The following starts an arbiter using the `/var/lib/mongodb/arb` as the [`dbPath`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-storage.dbPath) and  `rs` for the replica set name:

   **Warning:**

   Before you bind your instance to a publicly-accessible IP address, you must secure your cluster from unauthorized access. For a complete list of security recommendations, see [Security Checklist for Self-Managed Deployments](https://www.mongodb.com/docs/manual/administration/security-checklist.md#std-label-security-checklist). At minimum, consider [enabling authentication](https://www.mongodb.com/docs/manual/administration/security-checklist.md#std-label-checklist-auth) and [hardening network infrastructure.](https://www.mongodb.com/docs/manual/core/security-hardening.md#std-label-network-config-hardening)

   ```bash
   mongod --port 27017 --dbpath /var/lib/mongodb/arb --replSet rs --bind_ip localhost,<hostname(s)|ip address(es)>
   ```

3. Connect to the primary and add the arbiter to the replica set. Use the [`rs.addArb()`](https://www.mongodb.com/docs/manual/reference/method/rs.addarb.md#mongodb-method-rs.addArb) method, as in the following example which assumes that `m1.example.net` is the hostname associated with the specified ip address for the arbiter:

   ```javascript
   rs.addArb("m1.example.net:27017")
   ```

   This operation adds the arbiter running on port `27017` on the `m1.example.net` host.
