# 27 · How MongoDB hosts and applications connect

This chapter covers the **standalone deployment** used for the first implementation and smaller installations. Each standalone Ubuntu host runs one independent `mongod`, with its own data, users and backups. Managing several independent hosts from one terminal does not create replication or automatic failover. Production HA instead uses the [three-member replica set](28-remote-management-replica-set-and-recovery.md).

There are two separate connections: **`dbpilot` connects to manage MongoDB**, while **your application connects to read and write data**.

```mermaid
flowchart LR
    CLI["dbpilot on your laptop"]

    subgraph A["Ubuntu host A · production"]
        SSH_A["OpenSSH"]
        APP_A["Production application"]
        DB_A["mongod · 127.0.0.1:27017"]
        DATA_A[("Production data")]
        SSH_A -->|Forward MongoDB commands to loopback| DB_A
        APP_A -->|Read and write with app credentials| DB_A
        DB_A --> DATA_A
    end

    subgraph B["Ubuntu host B · staging"]
        SSH_B["OpenSSH"]
        APP_B["Staging application"]
        DB_B["mongod · 127.0.0.1:27017"]
        DATA_B[("Staging data")]
        SSH_B -->|Forward MongoDB commands to loopback| DB_B
        APP_B -->|Read and write with app credentials| DB_B
        DB_B --> DATA_B
    end

    CLI -->|Verified SSH when targeting production| SSH_A
    CLI -->|Verified SSH when targeting staging| SSH_B
```

## How a `dbpilot` command reaches MongoDB

1. `dbpilot database list production-01` resolves the host alias from local inventory.
2. The CLI verifies the SSH host key, authenticates to Ubuntu, and opens a temporary tunnel to MongoDB's loopback port on that host.
3. The MongoDB driver authenticates with a separate MongoDB account and requests the list of databases that account is allowed to see.
4. The CLI closes the tunnel when the command ends. MongoDB and application connections continue independently.

SSH credentials control who can establish the connection to the host. MongoDB credentials and roles control what the client can do inside the database. See [SSH architecture](09-ssh-architecture.md) and [database management](13-database-management.md).

## How applications connect

| Situation | Connection or behavior |
|---|---|
| Application on the MongoDB host | Connect to `127.0.0.1:27017` by default, with the application's own MongoDB credentials. The application must share the host's network namespace for this loopback address to work. |
| Application on another host | The application's loopback points to its own machine. Use a separately administered connection path, such as a persistent, restricted SSH tunnel. This is independent of `dbpilot`'s temporary management tunnel. |
| Multiple logical databases in one `mongod` | They share the process and server resources, but have separate namespaces. MongoDB roles govern which namespaces an account can access. |
| Copy production data to staging | An authorized operator can use the [backup and restore workflow](15-backup-and-restore.md) to copy data to a compatible, empty staging database. This is a one-time copy; later production writes do not appear in staging. |

To keep live copies of the same deployment across several MongoDB servers and automatically elect a primary when quorum is available, use a **MongoDB replica set**. Replica-set management is outside the current MVP; see the [proposed remote management and HA architecture](28-remote-management-replica-set-and-recovery.md) for topology, failover, backups and disaster recovery.
