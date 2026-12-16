> This page location: /docs.md > /docs/management.md > /docs/manual/administration/replica-set-deployment.md

> For the complete MongoDB documentation index, see www.mongodb.com/docs/llms.txt

# Deploy a Self-Managed Replica Set

## Overview

Three member [replica sets](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set) provide enough redundancy to survive most network partitions and other system failures. These sets also have sufficient capacity for many distributed read operations. Replica sets should always have an odd number of members. This ensures that [elections](https://www.mongodb.com/docs/manual/core/replica-set-elections.md) will proceed smoothly. For more about designing replica sets, see [the Replication overview.](https://www.mongodb.com/docs/manual/replication.md#std-label-replication)

This page covers how to deploy a replica set for [self-managed](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-self-managed) deployments.

To learn more about deploying a replica set for deployments hosted in MongoDB Atlas, see [Create a Cluster](https://www.mongodb.com/docs/atlas/tutorial/create-new-cluster/).

## Requirements

For production deployments, host each [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance on a separate machine serviced by redundant power circuits and redundant network paths. This includes instances running on virtual machines.

Before you can deploy a replica set, you must install MongoDB on each system that will be part of your [replica set](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set). If you have not already installed MongoDB, see the [installation tutorials.](https://www.mongodb.com/docs/manual/installation.md#std-label-tutorial-installation)

## Considerations When Deploying a Replica Set

### Architecture

In production, deploy each member of the replica set to its own machine. If possible, ensure that MongoDB listens on the default port of `27017`.

**Note:**

Outside of a rolling upgrade, all [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) members of a [replica set](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set) should use the same major version of MongoDB.

For more information, see [Replica Set Deployment Architectures.](https://www.mongodb.com/docs/manual/core/replica-set-architectures.md)

### Hostnames

**Important:**

To avoid configuration updates due to IP address changes, use DNS hostnames instead of IP addresses. It is particularly important to use a DNS hostname instead of an IP address when configuring replica set members or sharded cluster members.

Use hostnames instead of IP addresses to configure clusters across a split network horizon. Starting in MongoDB 5.0, nodes that are only configured with an IP address fail startup validation and do not start.

### IP Binding

Use the [`--bind_ip`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#std-option-mongod.--bind_ip) option to ensure that MongoDB listens for connections from applications on configured addresses.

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

### Connectivity

Ensure that network traffic can pass securely between all members of the set and all clients in the network .

Consider the following:

- Establish a virtual private network. Ensure that your network topology routes all traffic between members within a single site over the local area network.

- Configure access control to prevent connections from unknown clients to the replica set.

- Configure networking and firewall rules so that incoming and outgoing packets are permitted only on the default MongoDB port and only from within your deployment. See the IP Binding considerations.

Ensure that each member of a replica set is accessible by way of resolvable DNS or hostnames. You should either configure your DNS names appropriately or set up your systems' `/etc/hosts` file to reflect this configuration.

Each member must be able to connect to every other member. For instructions on how to check your connection, see [Test Connections Between all Members.](https://www.mongodb.com/docs/manual/tutorial/troubleshoot-replica-sets.md#std-label-replica-set-troubleshooting-check-connection)

### Configuration

Create the directory where MongoDB stores data files before deploying MongoDB.

Specify the [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) configuration in a [configuration file](https://www.mongodb.com/docs/manual/reference/configuration-options.md) stored in `/etc/mongod.conf` or a related location.

For more information about configuration options, see [Self-Managed Configuration File Options.](https://www.mongodb.com/docs/manual/reference/configuration-options.md)

## Deploy a Replica Set in the Terminal

Use the following steps to create a three-member [replica set](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-replica-set) from three existing [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instances running with [access control](https://www.mongodb.com/docs/manual/core/authorization.md#std-label-authorization) disabled.

To deploy a replica set with enabled [access control](https://www.mongodb.com/docs/manual/core/authorization.md#std-label-authorization), see [Deploy Self-Managed Replica Set With Keyfile Authentication](https://www.mongodb.com/docs/manual/tutorial/deploy-replica-set-with-keyfile-access-control.md#std-label-deploy-repl-set-with-auth). If you want to deploy a replica set from a single MongoDB instance, see [Convert a Standalone Self-Managed mongod to a Replica Set](https://www.mongodb.com/docs/manual/tutorial/convert-standalone-to-replica-set.md#std-label-server-replica-set-deploy-convert). For more information on replica set deployments, see the [Replication and Replica Set Fundamentals](https://www.mongodb.com/docs/manual/replication.md#std-label-replication) and [Replica Set Deployment Architectures](https://www.mongodb.com/docs/manual/core/replica-set-architectures.md#std-label-replica-set-architecture) documentation.

1. Start each member of the replica set with the appropriate options.

   For each member, start a [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance with the following settings:

   - Set [`replication.replSetName`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-replication.replSetName) option to the replica set name. If your application connects to more than one replica set, each set must have a distinct name.

   - Set [`net.bindIp`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-net.bindIp) option to the hostname/ip or a comma-delimited list of hostnames/ips.

   - Set any other settings as appropriate for your deployment.

   In this tutorial, the three [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instances are associated with the following hosts:

   | Replica Set Member | Hostname |
   | --- | --- |
   | Member 0 | `mongodb0.example.net` |
   | Member 1 | `mongodb1.example.net` |
   | Member 2 | `mongodb2.example.net` |

   The following example specifies the replica set name and the ip binding through the [`--replSet`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#std-option-mongod.--replSet) and [`--bind_ip`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#std-option-mongod.--bind_ip) command-line options:

   **Warning:**

   Before you bind your instance to a publicly-accessible IP address, you must secure your cluster from unauthorized access. For a complete list of security recommendations, see [Security Checklist for Self-Managed Deployments](https://www.mongodb.com/docs/manual/administration/security-checklist.md#std-label-security-checklist). At minimum, consider [enabling authentication](https://www.mongodb.com/docs/manual/administration/security-checklist.md#std-label-checklist-auth) and [hardening network infrastructure.](https://www.mongodb.com/docs/manual/core/security-hardening.md#std-label-network-config-hardening)

   ```bash
   mongod --replSet "rs0" --bind_ip localhost,<hostname(s)|ip address(es)>
   ```

   For `<hostname(s)|ip address(es)>`, specify the hostname(s) and/or ip address(es) for your [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance that remote clients (including the other members of the replica set) can use to connect to the instance.

   Alternatively, you can also specify the [`replica set name`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-replication.replSetName) and the [`ip addresses`](https://www.mongodb.com/docs/manual/reference/configuration-options.md#mongodb-setting-net.bindIp) in a [configuration file:](https://www.mongodb.com/docs/manual/reference/configuration-options.md)

   ```yaml
   replication:
      replSetName: "rs0"
   net:
      bindIp: localhost,<hostname(s)|ip address(es)>
   ```

   To start [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) with a configuration file, specify the configuration file's path with the [`--config`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#std-option-mongod.--config) option:

   ```bash
   mongod --config <path-to-config>
   ```

   In production deployments, you can configure a [init script](https://www.mongodb.com/docs/manual/reference/glossary.md#std-term-init-script) to manage this process. Init scripts are beyond the scope of this document.

2. Connect [`mongosh`](https://www.mongodb.com/docs/mongodb-shell.md#mongodb-binary-bin.mongosh) to one of the `mongod` instances.

   From the same machine where one of the [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) is running (in this tutorial, `mongodb0.example.net`), start [`mongosh`](https://www.mongodb.com/docs/mongodb-shell.md#mongodb-binary-bin.mongosh). To connect to the [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) listening to localhost on the default port of `27017`, simply issue:

   ```sh
   mongosh

   ```

   Depending on your path, you may need to specify the path to the [`mongosh`](https://www.mongodb.com/docs/mongodb-shell.md#mongodb-binary-bin.mongosh) binary.

   If your `mongod` is not running on the default port, specify the [`--port`](https://www.mongodb.com/docs/mongodb-shell/reference/options.md#std-option-mongosh.--port) option for `mongosh`.

3. Initiate the replica set.

   From [`mongosh`](https://www.mongodb.com/docs/mongodb-shell.md#mongodb-binary-bin.mongosh), run [`rs.initiate()`](https://www.mongodb.com/docs/manual/reference/method/rs.initiate.md#mongodb-method-rs.initiate) on replica set member 0.

   **Important:**

   Run [`rs.initiate()`](https://www.mongodb.com/docs/manual/reference/method/rs.initiate.md#mongodb-method-rs.initiate) on *only one* [`mongod`](https://www.mongodb.com/docs/manual/reference/program/mongod.md#mongodb-binary-bin.mongod) instance for the replica set.

   **Important:**

   To avoid configuration updates due to IP address changes, use DNS hostnames instead of IP addresses. It is particularly important to use a DNS hostname instead of an IP address when configuring replica set members or sharded cluster members.

   Use hostnames instead of IP addresses to configure clusters across a split network horizon. Starting in MongoDB 5.0, nodes that are only configured with an IP address fail startup validation and do not start.

   ```javascript
   rs.initiate( {
      _id : "rs0",
      members: [
         { _id: 0, host: "mongodb0.example.net:27017" },
         { _id: 1, host: "mongodb1.example.net:27017" },
         { _id: 2, host: "mongodb2.example.net:27017" }
      ]
   })

   ```

   MongoDB initiates a replica set, using the default replica set configuration.

4. View the replica set configuration.

   Use [`rs.conf()`](https://www.mongodb.com/docs/manual/reference/method/rs.conf.md#mongodb-method-rs.conf) to display the [replica set configuration object:](https://www.mongodb.com/docs/manual/reference/replica-configuration.md)

   ```javascript
   rs.conf()

   ```

   The replica set configuration object resembles the following:

   ```javascript
   {
      "_id" : "rs0",
      "version" : 1,
      "protocolVersion" : Long(1),
      "members" : [
         {
            "_id" : 0,
            "host" : "mongodb0.example.net:27017",
            "arbiterOnly" : false,
            "buildIndexes" : true,
            "hidden" : false,
            "priority" : 1,
            "tags" : {

            },
            "secondaryDelaySecs" : Long(0),
            "votes" : 1
         },
         {
            "_id" : 1,
            "host" : "mongodb1.example.net:27017",
            "arbiterOnly" : false,
            "buildIndexes" : true,
            "hidden" : false,
            "priority" : 1,
            "tags" : {

            },
            "secondaryDelaySecs" : Long(0),
            "votes" : 1
         },
         {
            "_id" : 2,
            "host" : "mongodb2.example.net:27017",
            "arbiterOnly" : false,
            "buildIndexes" : true,
            "hidden" : false,
            "priority" : 1,
            "tags" : {

            },
            "secondaryDelaySecs" : Long(0),
            "votes" : 1
         }
         
      ],
      "settings" : {
         "chainingAllowed" : true,
         "heartbeatIntervalMillis" : 2000,
         "heartbeatTimeoutSecs" : 10,
         "electionTimeoutMillis" : 10000,
         "catchUpTimeoutMillis" : -1,
         "getLastErrorModes" : {

         },
         "getLastErrorDefaults" : {
            "w" : 1,
            "wtimeout" : 0
         },
         "replicaSetId" : ObjectId("585ab9df685f726db2c6a840")
      }
   }

   ```

5. Ensure that the replica set has a primary.

   Use [`rs.status()`](https://www.mongodb.com/docs/manual/reference/method/rs.status.md#mongodb-method-rs.status) to identify the primary in the replica set.

**See also:**

[Deploy Self-Managed Replica Set With Keyfile Authentication](https://www.mongodb.com/docs/manual/tutorial/deploy-replica-set-with-keyfile-access-control.md#std-label-deploy-repl-set-with-auth)
