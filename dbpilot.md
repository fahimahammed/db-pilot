# dbpilot: project requirements and plan

**Status:** draft for approval · **Researched:** 2026-12-16 · **Phase:** requirements, no code yet

dbpilot is a MongoDB hosting and management platform. You install it on one control VPS and connect your database servers over SSH. It then builds and operates production MongoDB replica sets on them, covering failover, TLS, backups, point-in-time recovery, DNS, monitoring, scaling and updates.

Applications always connect directly to MongoDB. If dbpilot is down, databases keep serving and failover keeps working.

**Contents:** [1 Decisions](#1-key-decisions) · [2 Scope](#2-users-and-scope) · [3 Market](#3-market-analysis) · [4 Architecture](#4-architecture) · [5 Workflows](#5-core-workflows) · [6 Functional requirements](#6-functional-requirements) · [7 Quality targets](#7-quality-targets) · [8 Security](#8-security) · [9 Technology](#9-technology-stack) · [10 Data model](#10-data-model) · [11 Delivery plan](#11-delivery-plan) · [12 Testing](#12-test-strategy) · [13 Risks](#13-risks) · [14 Open decisions](#14-open-decisions) · [15 Sources](#15-sources)

Priorities used below: **P0** = first production release, **P1** = next release, **P2** = later.

---

## 1. Key decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Use Percona Server for MongoDB (PSMDB) 8.0 as the default engine**, not MongoDB Community | Percona Backup for MongoDB (PBM) supports only logical backups on Community. Physical and incremental backups need PSMDB. PSMDB also includes audit logging, hot backup and encryption at rest with Vault or KMIP. [S1][S2] |
| D2 | **Do not offer 9.0 yet** | MongoDB 9.0 is out (September 2026), but Percona's lifecycle page has no PSMDB 9.0 and PBM's support matrix does not list 9.0. Offering it now would mean a database without proven recovery. [S1][S3] |
| D3 | **Every database is a replica set from day one**, even a single node | PBM needs replication enabled, and a one-member set can grow to three members without rebuilding the data. |
| D4 | **MongoDB handles failover. dbpilot only observes it** | The controller must never be a single point of failure for database traffic. |
| D5 | **Clients use a `mongodb+srv://` address with stable per-member hostnames** | Drivers find the new primary themselves, so failover does not wait for a DNS change. A separate "current primary" record exists only for tools that cannot use a replica set address. |
| D6 | **Native packages with systemd** on database servers, not containers | Physical restore has to stop and start `mongod`. Native services keep that path simple and match the procedures in [`docs/mongodb/`](./docs/mongodb/README.md). |
| D7 | **Manage servers over SSH with a small root-owned helper**, not a custom always-on agent | There is no dbpilot daemon to patch on every server. `pbm-agent` is the only extra service that runs on each node. |
| D8 | **A restore creates a new cluster by default** | A wrong timestamp must not destroy the only good copy. |
| D9 | **Auto scaling starts as recommendations.** Automatic actions come later, and only on supported cloud providers | Software cannot add CPU or RAM to a server you own. More replicas add read capacity, not write capacity. |
| D10 | **First release is self-hosted, for one organisation.** Selling it as a public service is blocked until a legal review | See the licence warning below. |
| D11 | **The controller stores its state in one SQLite file**, not PostgreSQL | There is one controller VPS and few writes, so a separate database server adds work without benefit. The trade-off is that only one controller can be active, which the design already assumes. |
| D12 | **The controller installs natively with systemd**, not with Docker Compose (decided 2026-12-17) | One signed release holds dbpilot and its Node.js. Each version has its own folder under `/opt/dbpilot/releases/`, and `current` points to the running one. An update switches that link and a failed one switches it back, with the database copied first. Caddy from Ubuntu serves HTTPS. Nothing extra to run or patch. |
| D13 | **Server logs are read on demand**, not shipped to a log store (decided 2026-12-17) | The helper reads the MongoDB and backup agent logs over SSH when someone asks. Every step of every operation is kept in SQLite. No agent runs on database servers, and no second copy of the logs needs protecting. Metrics come from the controller's checks every minute. |

> **⚠️ Licence warning: resolve before selling hosting.** MongoDB and PSMDB use the Server Side Public License (SSPL). MongoDB's FAQ says a company offering publicly available MongoDB as a service "must release the software it uses to offer such service under the terms of the SSPL", including management, UI, API, automation, monitoring, backup and hosting software. Internal use is not treated as offering it to third parties. [S4] This is a business decision that needs a lawyer. The options are to release the whole service under SSPL, to obtain a commercial licence, or to stay self-hosted.

---

## 2. Users and scope

| User | Needs |
|---|---|
| **Owner** | Install dbpilot, connect servers, control access, storage and DNS |
| **Operator** | Create, scale, update, back up and restore databases safely |
| **Developer** | Get a working, secure connection string and see slow queries and metrics |
| **Automation** | Do the same through an API or CLI with limited permissions |

**In scope:** MongoDB replica sets on Ubuntu servers you own or rent, managed by web console, REST API and CLI.

**Out of scope for now:** other database engines, sharding, Kubernetes, Windows hosts, multi-tenant billing, and MongoDB Search or Vector Search.

### Your requirements, mapped

| Original requirement | Requirement IDs | Note |
|---|---|---|
| Primary/secondary replica set, 3-node production setup | FR-10, FR-11 | |
| Disaster recovery | FR-33, FR-34, NFR-3 | Includes loss of all nodes and of the controller |
| Zero-downtime migration | FR-60 to FR-62 | There is a short write pause at cutover |
| Choose version at setup, upgrade option | FR-12, FR-70, FR-71 | |
| Automatic failover while the app is down | FR-13 | |
| Point-in-time recovery to S3, RustFS or R2 | FR-30 to FR-33 | |
| TLS everywhere, private network, firewall | FR-20 to FR-22 | |
| Your own domain through Cloudflare | FR-23 | |
| Connection pools and users | FR-24, FR-25 | MongoDB pools live in the driver, see FR-25 |
| Single node to HA, plus read-only nodes | FR-14, FR-15 | |
| Auto and manual backup and recovery | FR-30 to FR-34 | |
| Auto scaling | FR-50 to FR-52 | Phased, see D9 |
| Metrics, logs and alerts | FR-40 to FR-43 | |
| Hands-off weekly updates | FR-70 | |
| Bind database to client IP or domain | FR-21 | |

---

## 3. Market analysis

| | **MongoDB Atlas** | **Databasify** | **OpenEverest** | **dbpilot (target)** |
|---|---|---|---|---|
| Model | Managed cloud service | Self-hosted, Apache 2.0 | Open source, on Kubernetes | Self-hosted on plain servers |
| Engines | MongoDB | Six engines | MongoDB (PSMDB), PostgreSQL, MySQL, Valkey | MongoDB only |
| Controls your servers | No | Yes, over SSH | Needs a Kubernetes cluster | Yes, over SSH |
| Failover | Built in | Engine-native | Not researched | Engine-native |
| PITR for MongoDB | Yes | 7.0 and 8.0 only, not 9.0 | Yes (vendor claim) | 8.0 at launch |
| Compute auto scaling | Yes | Not found in its docs | Not researched | Recommend first, then automate |
| Team roles | Yes | Single owner | Not researched | Owner, Operator, Viewer |

Sources: [S5][S6][S7][S8], plus the Databasify source analysis in `idea-mvp/databasify` (local only, git-ignored).

**Where dbpilot can win.** Databasify is broad. dbpilot should be the deepest option for MongoDB:

1. **Proven recovery.** Scheduled restore drills show the last date a backup was actually restored, not just uploaded.
2. **Faster failover for clients.** SRV discovery avoids waiting for a DNS record to move.
3. **Safe operations.** Every risky action shows a plan, checks quorum first, and can resume after a crash.
4. **Team access.** Roles and an audit log from the first production release.

**Lessons from the MVP code**

| Finding in `idea-mvp` | What dbpilot does |
|---|---|
| `db-house` claims failover in 3 seconds or less with "zero data loss" | Publishes measured numbers. MongoDB documents a median of up to 12 seconds with default settings, and only majority-acknowledged writes are protected. [S9] |
| `db-house` keeps backups on a database node | Stores every backup off the database hosts |
| `db-house` restores over the live database with `--drop` | Restores to a new cluster, then switches over |
| `db-house` disables Transparent Huge Pages for all versions | Follows the version: enabled for 8.0 and later, disabled for 7.0 and earlier. [S10] |
| `db-house` can expose members on public IPs | Requires a private network or WireGuard between members |
| Databasify's documented TLS profile lets MongoDB clients skip certificate checks | Connection strings always verify the CA |

---

## 4. Architecture

### 4.1 System overview

```mermaid
flowchart LR
    User["Owner, operator or CI"]
    App["Your application<br/>MongoDB driver"]

    subgraph Controller["Controller server"]
        Proxy["Caddy<br/>HTTPS"]
        API["API and web console"]
        Worker["Operation worker"]
        DB[("SQLite file<br/>state, jobs, audit")]
        Obs["VictoriaMetrics<br/>VictoriaLogs, vmalert"]
        Proxy --> API
        API --> DB
        Worker --> DB
        Obs --> API
    end

    subgraph Cluster["Replica set on a private network"]
        N1["Node 1<br/>primary"]
        N2["Node 2<br/>secondary"]
        N3["Node 3<br/>secondary"]
        N1 <-->|"TLS"| N2
        N1 <-->|"TLS"| N3
        N2 <-->|"TLS"| N3
    end

    S3[("S3 storage<br/>R2 or RustFS")]
    DNS["Cloudflare DNS"]
    Mail["Email"]
    Beat["External heartbeat check"]

    User -->|"HTTPS"| Proxy
    Worker -->|"SSH and MongoDB TLS"| Cluster
    Worker --> DNS
    App -->|"SRV lookup"| DNS
    App ==>|"Direct TLS connection"| Cluster
    Cluster -->|"Backups and oplog"| S3
    Cluster -->|"Push metrics and logs"| Obs
    API --> Mail
    Worker -.->|"I am alive"| Beat
```

### 4.2 What runs on each database server

```mermaid
flowchart TB
    subgraph Host["Ubuntu 24.04 server, XFS data disk"]
        FW["nftables<br/>default deny"]
        Mongod["mongod<br/>PSMDB 8.0"]
        PBM["pbm-agent"]
        Helper["dbpilot helper<br/>runs on demand, then exits"]
        Data[("Data volume")]
        FW --> Mongod
        Mongod --> Data
        PBM --> Mongod
        Helper -.-> Mongod
        Helper -.-> FW
        Helper -.-> PBM
    end
    Ctl["Controller"] -->|"SSH, pinned host key"| Helper
    PBM --> Store[("S3 storage")]
    Ctl -->|"TLS, status every minute"| Mongod
```

Metrics and logs are pushed out, so no monitoring port is opened on a database server.

### 4.3 What still works when something fails

| Failure | Databases | Failover | Backups | Impact |
|---|---|---|---|---|
| Controller down | ✅ | ✅ | Oplog archiving continues. New base backups wait | No console, alerts or changes. The external heartbeat alerts you |
| One of three nodes down | ✅ after election | ✅ | ✅ | Short write pause if it was the primary |
| Two of three nodes down | Reads only, if the client allows secondary reads | ❌ no majority | ❌ | Guided recovery. Never forced automatically |
| S3 down | ✅ | ✅ | ❌ PITR gap grows | Alert. A new base backup may be needed |
| Cloudflare API down | ✅ | ✅ | ✅ | Existing names keep resolving. DNS changes wait |
| Whole site lost | ❌ | ❌ | Safe off-site | Restore to new servers (section 5.4) |

---

## 5. Core workflows

### 5.1 Setup

```mermaid
flowchart TD
    A["1. Install dbpilot on the controller"] --> B["2. Create owner account and enable 2FA"]
    B --> C["3. Add 1 or 3 servers by SSH"]
    C --> D{"Preflight passes?<br/>OS, kernel, CPU, disk, clock, network"}
    D -->|"No"| E["Show the exact fix"]
    E --> C
    D -->|"Yes"| F["4. Choose version, backup storage and domain"]
    F --> G["5. Review plan and create cluster"]
    G --> H["Harden OS, install PSMDB, issue TLS,<br/>start replica set, publish DNS"]
    H --> I["First backup and health check"]
    I --> J["6. Create database and user"]
    J --> K["7. Allow client IP or domain"]
    K --> L["8. Copy connection string and connect"]
```

### 5.2 Automatic failover

```mermaid
sequenceDiagram
    participant App as Application driver
    participant P as Node 1 (primary)
    participant S1 as Node 2
    participant S2 as Node 3
    participant D as dbpilot

    App->>P: Write with majority acknowledgement
    P-->>App: Confirmed
    Note over P: Node 1 fails
    S1->>S2: No heartbeat past the election timeout, request vote
    S2-->>S1: Vote granted, 2 of 3
    Note over S1: Node 2 becomes primary
    App->>S1: Driver finds new primary and retries the write
    S1-->>App: Confirmed
    D->>S1: Observe role change
    D-->>D: Record event, send alert, update primary DNS record
    Note over P: Node 1 returns as a secondary and catches up
```

dbpilot is not in the failover path. If it is offline, every step except the last observation still happens.

### 5.3 Backup and point-in-time recovery

```mermaid
flowchart LR
    Sched["Daily schedule<br/>or Back up now"] --> Base["Physical base backup<br/>from a secondary"]
    Oplog["Continuous oplog slices<br/>every minute"] --> Bucket[("S3 bucket with<br/>delete protection")]
    Base --> Bucket
    Bucket --> Check{"Oplog chain<br/>has no gaps?"}
    Check -->|"Yes"| Window["Show restorable window"]
    Check -->|"No"| Alert["Alert and take new base backup"]
    Window --> Pick["Pick a time"]
    Pick --> New["Restore to a new cluster"]
    New --> Verify["Verify data, indexes and users"]
    Verify --> Switch["Switch the application"]
    Window --> Drill["Scheduled restore drill"]
    Drill --> Proof["Record proven recovery time"]
```

PBM's default slice is 10 minutes. dbpilot sets it to 1 minute to reduce possible data loss, and must load-test that setting. [S11]

### 5.4 Disaster recovery

```mermaid
sequenceDiagram
    actor Op as Operator
    participant C as New controller
    participant S3 as Off-site storage
    participant N as New servers
    participant App as Application

    Note over Op,App: Original site and controller are both lost
    Op->>C: Install dbpilot and supply the recovery key
    C->>S3: Restore encrypted controller state
    Op->>C: Confirm the old cluster is fenced off
    C->>N: Preflight and prepare servers
    N->>S3: Read base backup and oplog slices
    N->>N: Restore to the chosen time
    C->>N: Verify data and replica set health
    C->>C: Update DNS to the new members
    App->>N: Reconnect with the same address
    C->>S3: Take a new base backup
```

### 5.5 Migration from an existing MongoDB

```mermaid
flowchart TD
    A["Connect source: Atlas, Community, Enterprise or PSMDB"] --> B{"Live sync possible?"}
    B -->|"No"| C["Show blockers and offer<br/>dump and restore with downtime"]
    B -->|"Yes"| D["Copy data with Percona ClusterSync"]
    D --> E["Keep syncing changes"]
    E --> F["Recreate users and roles"]
    F --> G["Compare counts, indexes and samples"]
    G --> H{"Lag near zero<br/>and checks pass?"}
    H -->|"No"| E
    H -->|"Yes"| I["Pause writes on the source"]
    I --> J["Apply last changes and finalize"]
    J --> K["Switch the application address"]
    K --> L["Keep source read-only as fallback"]
```

ClusterSync does not copy users or time-series collections and has no reverse sync. Once new writes reach the target, going back to the source loses them, so the console must say this before cutover. [S12]

### 5.6 Rolling update

```mermaid
flowchart TD
    A["Maintenance window opens"] --> B{"3 healthy voters, low lag,<br/>recent backup, no other operation?"}
    B -->|"No"| C["Skip and alert"]
    B -->|"Yes"| D["Update one secondary"]
    D --> E{"Healthy and caught up?"}
    E -->|"No"| F["Stop, keep remaining nodes<br/>on the old version, alert"]
    E -->|"Yes"| G{"More secondaries?"}
    G -->|"Yes"| D
    G -->|"No"| H["Step down the primary"]
    H --> I["Update the former primary"]
    I --> J["Verify cluster and record result"]
```

### 5.7 How every operation runs

```mermaid
stateDiagram-v2
    [*] --> Planned
    Planned --> Running: approved and cluster lock taken
    Planned --> Cancelled: rejected
    Running --> Succeeded: result verified
    Running --> Failed: step failed safely
    Running --> Unknown: connection lost mid-step
    Unknown --> Running: real state checked, safe to resume
    Unknown --> NeedsOperator: cannot be proven safe
    Failed --> Running: retry from failed step
    NeedsOperator --> Running: operator decides
    Succeeded --> [*]
    Cancelled --> [*]
```

Only one changing operation runs per cluster at a time. Steps must be safe to repeat, and a lost connection is never treated as success or blindly retried.

---

## 6. Functional requirements

### Platform and access

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-01 | Install dbpilot with one documented command | A fresh Ubuntu 24.04 server reaches the owner setup page over HTTPS, and setup cannot be repeated | P0 |
| FR-02 | Sign-in with 2FA, and roles: Owner, Operator, Viewer | Each role is tested against every API route. Viewers cannot see secrets or change anything | P0 |
| FR-03 | Audit log | Every change records who, what, when, target and result, without secrets | P0 |
| FR-04 | REST API with scoped tokens, and a CLI built on it | Everything in the console is possible through the API. Tokens can expire and be revoked | P0 API, P1 CLI |
| FR-05 | Encrypted controller backup and restore | A consistent SQLite snapshot goes to off-site storage every hour and after each changing operation. A new controller takes over existing clusters using the backup and recovery key | P0 |

### Servers and clusters

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-06 | Add servers over SSH | Host key is shown and pinned. A changed key blocks the connection | P0 |
| FR-07 | Preflight checks | Unsupported OS, CPU, kernel, filesystem, clock, disk or network is refused before any change | P0 |
| FR-08 | Create servers through a cloud provider API | One provider creates a server that passes the same preflight. A retry never creates a duplicate | P1 |
| FR-10 | Create a 3-node replica set | One primary and two secondaries on separate servers, all healthy over verified TLS | P0 |
| FR-11 | Placement safety | Two members on one server are refused. Members in the same zone trigger a warning | P0 |
| FR-12 | Choose the MongoDB version | Only versions that passed the full release tests, including PITR, can be selected | P0 |
| FR-13 | Automatic failover | With the controller off, killing the primary leads to successful writes on a new primary | P0 |
| FR-14 | Grow from one node to three | Data stays online. Each new member joins without a vote until caught up. Two nodes are never shown as highly available | P0 |
| FR-15 | Read-only nodes | Added as members that cannot vote or become primary (priority 0, votes 0) and reachable by tagged reads, with a stale-read warning | P1 |
| FR-16 | Replace or remove a member | One voting change at a time. Refused if it would break the majority | P0 |
| FR-17 | Manual switchover and guided recovery | Planned stepdown works. Forced reconfiguration needs a typed confirmation and a data-loss warning | P0 |
| FR-18 | Delete a cluster | Needs typed confirmation, offers a final backup, and keeps existing backups by default | P0 |

### Connectivity

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-20 | TLS everywhere | Plain connections are refused. Certificates renew without downtime and alert before expiry | P0 |
| FR-21 | Allow clients by IP, CIDR or domain | Default is deny. Domains are re-resolved on a schedule, the last good result is kept on DNS failure, and `0.0.0.0/0` needs a warning and confirmation | P0 |
| FR-22 | Private networking | Members talk over a private network, or over WireGuard when none exists | P0 private, P1 WireGuard |
| FR-23 | Your own domain through Cloudflare | Creates member records, an SRV record and a primary record, all DNS-only. Cloudflare's proxy handles only HTTP, so it cannot carry MongoDB traffic [S13] | P0 |
| FR-24 | Databases and users | Users get access per database. Passwords are shown once, can be rotated, and never appear in logs | P0 |
| FR-25 | Connection pool management | Sets server connection limits, suggests `maxPoolSize` from the number of app instances, includes it in the connection string, and alerts at 80% use | P0 |

> MongoDB has no PgBouncer equivalent that dbpilot should add. Pools live inside each driver, so the useful feature is correct sizing, limits and alerts.

### Backup and recovery

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-30 | Automatic backups | Daily base backup from a secondary where possible, with schedule and retention settings. Default retention is 7 days | P0 |
| FR-31 | Manual backup | Runs on demand, can be labelled, and can be kept past normal retention | P0 |
| FR-32 | S3-compatible storage | Write, read, list and delete are tested when storage is added. R2 is qualified first, then RustFS | P0 |
| FR-33 | Restore to any second in the window | The restored data matches a known marker before and after the chosen time. Gaps in the window are shown, not hidden | P0 |
| FR-34 | Restore drills | A scheduled drill restores to a temporary target, checks the data, and records the real recovery time | P0 manual, P1 scheduled |
| FR-35 | Protect backups from deletion | A stolen database-server credential cannot delete protected backups | P0 |

> **R2 and locking:** R2 does not implement the S3 Object Lock API, but it has its own bucket locks, which block overwrites and deletes. [S14] dbpilot must set them through Cloudflare's API and test that PBM's own metadata files still work under the lock rules.

### Monitoring

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-40 | Metrics | CPU, memory, disk, network, connections, operations, cache, replication lag and oplog window. Missing data is shown as missing, never as zero | P0 |
| FR-41 | Logs and live activity | Search MongoDB and operation logs, and follow a running operation live | P0 |
| FR-42 | Email alerts | Covers node down, new primary, lost quorum, lag, disk, failed backup, PITR gap and certificate expiry. Alerts are grouped and send a recovery notice | P0 |
| FR-43 | External heartbeat | You are alerted by an independent service when the controller itself stops | P0 |
| FR-44 | Slow query view | Shows slow query shapes and missing-index hints, with values redacted | P1 |
| FR-45 | Webhook alerts | Discord, Slack and generic webhooks | P1 |

### Scaling

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-50 | Scaling recommendations | Explains what to change and shows the evidence. Takes no action | P1 |
| FR-51 | Approved scaling | Disk growth, rolling server resize, or added read-only node, one node at a time, after approval | P1 |
| FR-52 | Automatic scaling | Runs within a set minimum, maximum and budget on supported providers. Stops if the cluster is unhealthy, metrics are stale or a backup is too old | P2 |

Starting thresholds, taken from Atlas and to be tuned with real data: scale up at CPU or memory above 90% for 10 minutes or 75% for 1 hour. Grow disk near 90%, with an alert at 80%. Scale down only after 24 stable hours with CPU below 45%. [S5]

### Migration

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-60 | Source check | Lists every blocker before copying: version, roles, oplog size, time-series collections, unsupported tiers | P1 |
| FR-61 | Live migration | Initial copy and continuous sync, with visible progress and lag | P1 |
| FR-62 | Guided cutover | Measures the write pause, verifies the data and explains the point of no return | P1 |
| FR-63 | Import from a dump | A standard `mongodump` archive can be restored into a new database | P0 |

### Updates

| ID | Requirement | Done when | Priority |
|---|---|---|---|
| FR-70 | Weekly automatic patch updates | Follows section 5.6, only to patches that passed dbpilot's tests. Can be deferred. Single nodes warn about downtime | P0 |
| FR-71 | Major version upgrade | Manual only, with a compatibility check, fresh backup and test restore. The feature version is raised separately after a trial period | P1 |
| FR-72 | dbpilot self-update | Backs up its state first and returns to the previous version if the health check fails | P0 |

---

## 7. Quality targets

These are engineering goals to prove by testing. They are **not** customer promises or an SLA until measured.

| ID | Area | Target for a 3-node cluster |
|---|---|---|
| NFR-1 | Availability | 99.95% monthly, with members in separate failure zones |
| NFR-2 | Failover | Writes resume within 30 seconds for 95% of tests. MongoDB documents a median election of up to 12 seconds with default settings [S9] |
| NFR-3 | Data loss (RPO) | One node lost: none for majority-acknowledged writes. Whole cluster lost: 5 minutes or less |
| NFR-4 | Recovery time (RTO) | 100 GB restored and verified on ready servers within 60 minutes |
| NFR-5 | Planned work | No full outage during patching. One election pause per update |
| NFR-6 | Independence | Databases run normally through a 24-hour controller outage |
| NFR-7 | Scale | One controller manages 50 clusters or 150 nodes |
| NFR-8 | Console speed | 95% of API reads finish within 300 ms |
| NFR-9 | Resumability | Killing the worker at any step never corrupts a cluster or repeats an unsafe step |
| NFR-10 | Accessibility | Console meets WCAG 2.2 AA |

---

## 8. Security

```mermaid
flowchart LR
    subgraph Public["Internet"]
        U["User"]
        X["Unknown client"]
    end
    subgraph Ctl["Controller: highest trust"]
        Auth["2FA, roles, audit"]
        Sec["Encrypted secrets"]
        Exec["Allowed operations only"]
        Auth --> Exec
        Sec --> Exec
    end
    subgraph Node["Database server"]
        Fire["Firewall allowlist"]
        Tls["TLS required"]
        Login["SCRAM login and roles"]
        DB[("Data")]
        Fire --> Tls --> Login --> DB
    end
    U -->|"HTTPS"| Auth
    Exec -->|"SSH, pinned key"| Node
    Client["Allowed application"] --> Fire
    X -. "blocked" .-> Fire
```

| ID | Control |
|---|---|
| SEC-1 | **Secrets** are encrypted before they are written to SQLite. The database file is readable only by the dbpilot service. The master key is stored outside it, and a separate recovery key is kept offline |
| SEC-2 | **SSH** uses a separate key per cluster, pinned host keys, no password login and no agent forwarding |
| SEC-3 | **Root access** goes only through a root-owned helper with a fixed list of operations and validated input. Uploaded scripts never run as root |
| SEC-4 | **Certificates** come from a private CA per cluster. Members use X.509 to authenticate to each other |
| SEC-5 | **MongoDB accounts** are separate for admin, backup, monitoring, migration and applications, each with the least access needed |
| SEC-6 | **Secrets never appear** in command arguments, logs, error messages or audit records. Automated tests check this |
| SEC-7 | **Storage credentials** are separate per cluster. Permission to change retention is never given to a database server |
| SEC-8 | **Encryption at rest** uses disk encryption in P0 and PSMDB with Vault or KMIP in P1 |
| SEC-9 | **Supply chain:** signed releases, software bill of materials, locked dependencies and vulnerability scans in CI |
| SEC-10 | **Independent security review** before the first production release |

The controller can reach every database server, so it is the most valuable target. Put its console behind a VPN or IP allowlist.

---

## 9. Technology stack

| Layer | Choice | Reason |
|---|---|---|
| Language | TypeScript (strict) on Node.js 26 LTS | One language for API, worker, CLI and console. Supported until April 2029 [S15] |
| API | Fastify, Zod, OpenAPI | Validated input, with the CLI client generated from the schema |
| Console | React, Vite, TanStack Query, Tailwind | Mature and well suited to live dashboards |
| State and jobs | SQLite (`better-sqlite3`, WAL mode) with a small built-in jobs table | One file and no database server or Redis to run. State and jobs share one transaction |
| SSH | `ssh2` behind an internal adapter | Streams, SFTP and host key checks |
| Node helper | Go, single static binary | No runtime needed on database servers, and easy to audit |
| Database | PSMDB 8.0 on Ubuntu 24.04 `amd64` | One combination tested properly first. Add `arm64` and 26.04 later |
| Backup | Percona Backup for MongoDB | Physical, incremental and point-in-time recovery |
| Migration | Percona ClusterSync for MongoDB 1.x | Continuous sync. The target must be PSMDB, which matches D1 |
| Metrics and logs | The controller checks every member over TLS each minute. Server logs are read on demand through the helper. Operation events are kept in SQLite (D13) | Nothing to run on database servers, and no log store to protect |
| Storage | Cloudflare R2 for VPS testing and production. RustFS is the self-hosted option | RustFS reached 1.0 in September 2026. MinIO's community repository is archived. R2's free tier includes 10 GB [S14][S16][S17] |
| Controller packaging | Native systemd service from a signed release, with its own Node.js, under `/opt/dbpilot`. Caddy from Ubuntu for HTTPS. `install.sh` installs it and `dbpilot-update` updates it (D12) | One command to install, automatic HTTPS, and a rollback that is one link switch |
| Tests | Vitest, Playwright, real VPS servers | Containers cannot prove systemd, kernel or reboot behaviour |

> **Kernel check:** MongoDB warns that Linux kernels 6.19 to 7.0.13 can crash it, and that some releases exit at startup on Ubuntu's `7.0.0-XX-generic` kernels. Preflight must block these combinations. **Ubuntu 24.04 is affected too:** on 2026-12-16 its normal AWS kernel and its optional HWE kernel were both 7.0.0, while the standard and `linux-aws-lts-24.04` kernels stayed on 6.8. Database servers must stay on 6.8, and dbpilot must also check the kernel that will start after the next reboot. [S10][S18]

**SQLite rules**

- Keep the file on a local disk, never on network storage. The API and worker run on the same server and share it.
- Turn on WAL mode, foreign keys and a busy timeout. Keep write transactions short, and never hold one open during an SSH or network call.
- Back up with SQLite's online backup, never by copying the live file.
- Keep all SQL behind one interface, so PostgreSQL can replace it if dbpilot ever needs several active controllers.

### Code structure

```mermaid
flowchart TD
    Web["apps/web"] --> Client["packages/api-client"]
    Cli["apps/cli"] --> Client
    Client -->|"HTTPS"| Api["apps/api"]
    Api --> Core["packages/core<br/>rules, plans, operations"]
    Worker["apps/worker"] --> Core
    Core --> Ports["Interfaces"]
    Ports --> Ssh["SSH and node helper"]
    Ports --> Mongo["MongoDB and PBM"]
    Ports --> Dns["Cloudflare"]
    Ports --> Cloud["Cloud provider"]
    Ports --> Db["SQLite"]
```

`packages/core` contains no SSH, HTTP or SQL code, so safety rules can be tested without servers.

---

## 10. Data model

```mermaid
erDiagram
    PROJECT ||--o{ CLUSTER : contains
    PROJECT ||--o{ MEMBERSHIP : grants
    USER ||--o{ MEMBERSHIP : has
    CLUSTER ||--|{ NODE : has
    SERVER ||--o| NODE : hosts
    CLUSTER ||--o{ DB_USER : has
    CLUSTER ||--o{ ACCESS_RULE : allows
    CLUSTER ||--o{ OPERATION : runs
    OPERATION ||--|{ OPERATION_STEP : includes
    CLUSTER ||--o{ BACKUP : creates
    STORAGE_TARGET ||--o{ BACKUP : stores
    BACKUP ||--o{ RESTORE_DRILL : proves
    CLUSTER ||--o{ ALERT : raises
    USER ||--o{ AUDIT_EVENT : causes

    CLUSTER {
        uuid id
        string name
        string version
        string status
        string maintenance_window
    }
    NODE {
        uuid id
        string hostname
        string intended_role
        string observed_role
        datetime observed_at
    }
    OPERATION {
        uuid id
        string type
        string status
        string requested_by
        json plan
    }
    BACKUP {
        uuid id
        string type
        datetime restorable_from
        datetime restorable_to
        datetime last_proven_at
    }
```

Intended and observed state are stored separately. The primary is always an observed role, never a fixed setting.

---

## 11. Delivery plan

Each phase ends with a gate. The next phase's risky work does not start until the gate passes. Dates are left out because team size is not decided.

```mermaid
flowchart LR
    P0["Phase 0<br/>Foundation"] --> P1["Phase 1<br/>Single node"]
    P1 --> P2["Phase 2<br/>Backup and PITR"]
    P2 --> P3["Phase 3<br/>High availability"]
    P3 --> P4["Phase 4<br/>Production release"]
    P4 --> P5["Phase 5<br/>Migration and scaling"]
    P5 --> P6["Phase 6<br/>Automation"]
    Legal["Legal review"] -.->|"required before<br/>public hosting"| P6
```

| Phase | Build | Gate |
|---|---|---|
| **0 Foundation** | Repository, CI, VPS test servers, sign-in and roles, operation engine, SSH, preflight | Wrong host key is refused. The worker can be killed at any step and resumes safely |
| **1 Single node** | Node helper, PSMDB install, TLS, firewall, users, DNS, basic metrics | A test app connects from an allowed IP and is blocked from any other |
| **2 Backup and PITR** | S3 storage, schedules, oplog archiving, restore to new cluster, controller backup | Data is restored to a chosen second with the original servers **and** controller gone |
| **3 High availability** | 3-node clusters, one-to-three growth, member replacement, switchover, guided recovery | 100 forced failovers pass with no loss of majority-acknowledged writes |
| **4 Production release** | Full alerts, logs, rolling updates, self-update, documentation, security review | All P0 items pass, there are no open critical findings, and a 30-day trial runs cleanly |
| **5 Migration and scaling** | ClusterSync migration, read-only nodes, one cloud provider, recommendations, approved scaling, CLI | A live workload moves from Atlas with a measured write pause |
| **6 Automation** | Automatic scaling, multi-region clusters, more providers, newer MongoDB versions | Fault tests show automation stops whenever the cluster is not healthy |

Backups come **before** high availability on purpose. Replication copies an accidental delete to every node within moments, and only a backup can undo it.

### Start here

1. Approve or change decisions D1 to D11.
2. Answer the open decisions in section 14.
3. Run [Part A of the testing guide](./docs/05-human-testing-guide.md) by hand on one VPS: PSMDB 8.0, PBM and R2, with a restore to a chosen second. It tests the riskiest assumption before any product code is written.
4. Start Phase 0 with the [Phase 0A build plan](./docs/plans/2026-12-16-phase-0a-foundation.md).

---

## 12. Test strategy

Manual tests run on real VPS servers: 1 for a single node, 2 for restore, 3 for failover, and 4 for restore beside a 3-node cluster. These counts do not include the control server, which is always its own VPS. Steps are in the [human testing guide](./docs/05-human-testing-guide.md).

| Level | What it proves |
|---|---|
| Unit | Planning, quorum rules, permissions, input validation and redaction |
| Integration | A real SQLite file and an in-process SSH server. MongoDB and PBM are tested on VPS servers |
| VPS | Install, systemd, firewall, reboot, disk full and upgrades on real Ubuntu |
| Failure | Primary killed, network split, clock drift, S3 outage, controller killed mid-step |
| Recovery | PITR marker test on every release, and full disaster rehearsal before each major release |
| Security | Role checks on every route, secret leak tests, helper input fuzzing |
| End to end | Section 5.1 from install to connected app, through the console |

**A MongoDB version becomes selectable only after** install, failover, backup, PITR, update and replacement tests all pass on the exact OS, CPU type, PSMDB and PBM versions.

---

## 13. Risks

| Risk | Impact | Response |
|---|---|---|
| SSPL obligations for public hosting | Critical | Self-hosted first. Legal review before offering a service (D10) |
| Controller is compromised | Critical | 2FA, VPN, limited helper, separate backup retention rights, security review |
| Backup exists but cannot be restored | Critical | Restore drills, gap detection, and a PITR test on every release |
| Wrong operation during lost quorum | Critical | No automatic forced changes. Typed confirmation with a data-loss warning |
| PSMDB or PBM trails new MongoDB versions | High | Offer tested versions only and review Percona's lifecycle page monthly |
| 1-minute oplog slices add load or storage cost | Medium | Measure in Phase 2 and make the interval configurable |
| R2 bucket locks conflict with PBM file updates | Medium | Test in Phase 2 and scope lock rules by prefix |
| Private CA is inconvenient for developers | Medium | Ready-to-copy examples for each driver and a CA download |
| Controller disk fails and the SQLite file is lost | High | Off-site snapshots (FR-05) and a tested rebuild. Databases keep running meanwhile |
| Scope grows too quickly | High | One OS, one version and one topology until Phase 4 passes |

---

## 14. Open decisions

| # | Question | Recommended default |
|---|---|---|
| Q1 | Self-hosted product, or a hosting service sold to customers? | Self-hosted first |
| Q2 | Which licence will dbpilot use? | Decide with the lawyer, because the SSPL may limit the choice |
| Q3 | Which cloud provider comes first? | The one you already use |
| Q4 | How large is the biggest expected database? | Design and test for 100 GB first |
| Q5 | Is the 5-minute data loss limit acceptable when a whole site is lost? | Yes for the first release |
| Q6 | How many developers will work on it? | Needed before setting dates |

---

## 15. Sources

Checked on 2026-12-16. Recheck version and price facts before each release.

| Ref | Source |
|---|---|
| S1 | [PBM supported versions](https://docs.percona.com/percona-backup-mongodb/details/versions/) |
| S2 | [PSMDB compared with MongoDB](https://docs.percona.com/percona-server-for-mongodb/8.0/comparison.html) |
| S3 | [Percona lifecycle for MongoDB software](https://www.percona.com/release-lifecycle-percona-software-for-mongodb/) and [MongoDB lifecycle](https://www.mongodb.com/legal/support-policy/lifecycles). PSMDB 8.0 is supported until 31 October 2029 |
| S4 | [MongoDB SSPL FAQ](https://www.mongodb.com/legal/licensing/server-side-public-license/faq) |
| S5 | [Atlas auto scaling](https://www.mongodb.com/docs/atlas/cluster-autoscaling-compute-core/) and [storage scaling](https://www.mongodb.com/docs/atlas/cluster-autoscaling/) |
| S6 | [Databasify PITR](https://docs.databasify.io/backups/point-in-time-recovery/) |
| S7 | [Databasify engines](https://docs.databasify.io/databases/engines/) |
| S8 | [Solanica on OpenEverest](https://solanica.io/vs/mongodb-atlas/) (vendor page, read through a search summary) |
| S9 | [Replica set elections](https://www.mongodb.com/docs/manual/core/replica-set-elections/) |
| S10 | [MongoDB production notes](https://www.mongodb.com/docs/manual/administration/production-notes/) |
| S11 | [PBM point-in-time recovery](https://docs.percona.com/percona-backup-mongodb/features/point-in-time-recovery.html) |
| S12 | [Percona ClusterSync](https://docs.percona.com/percona-clustersync-for-mongodb/) |
| S13 | [Cloudflare proxy status](https://developers.cloudflare.com/dns/proxy-status/) |
| S14 | [R2 S3 compatibility](https://developers.cloudflare.com/r2/api/s3/api/), [bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/), [pricing](https://developers.cloudflare.com/r2/pricing/) |
| S15 | [Node.js release schedule](https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule) |
| S16 | [RustFS 1.0 announcement](https://rustfs.com/blog/announcing-rustfs-1-0-0-ga/) (vendor claim) |
| S17 | [MinIO community edition archived](https://stormdevelopments.ca/blog/minio-s-community-edition-is-archived-what-still-runs-in-2026/) (third party, read through a search summary) |
| S18 | [Ubuntu 24.04 package index](http://archive.ubuntu.com/ubuntu/dists/noble-updates/main/binary-amd64/) (kernel package versions) |

**Project references:** [`docs/`](./docs/README.md) holds the implementation, setup, testing and production guides. [`docs/mongodb/`](./docs/mongodb/README.md) holds replica set procedures for deploy, expand, replace, remove, arbiter and multi-region. `idea-mvp/` holds the earlier Databasify and `db-house` analysis. It is git-ignored, so it exists only on machines that have a copy.




Resume this session with:
claude --resume 936dc07b-6047-481d-9ce2-6216c320c3a9