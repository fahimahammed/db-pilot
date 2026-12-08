# 27 · Architecture, connectivity and failover

**Production topology:** one Ubuntu management server, one CLI installation and local state store, three native MongoDB members on separate Ubuntu hosts, and independent backup storage. Use distinct host/zone failure domains where latency permits. The manager is a single point of administration and scheduled work; it is not a database voter, application proxy, or requirement for election. A laptop may run the standalone workflow. In managed mode, operators SSH into the manager rather than maintaining competing inventories and write coordinators.

```mermaid
flowchart LR
    OP["Operator or CI"]
    APP["Application MongoDB driver"]
    subgraph Manager["Management host · Ubuntu"]
        CLI["dbpilot · validated CLI commands"]
        CORE["Core services · operations and topology"]
        TIMER["systemd timers and one-shot jobs"]
        STORE[("SQLite · inventory-adjacent operations, metrics and outbox")]
        VAULT["OS-protected credential references"]
        SENDER["Discord delivery adapter"]
        CLI --> CORE
        TIMER --> CORE
        TIMER --> SENDER
        CORE <--> STORE
        SENDER <--> STORE
        VAULT -.-> CORE
        VAULT -.-> SENDER
    end
    subgraph DB["Private MongoDB replica set · prod-rs"]
        A["mongo-1 · current primary"]
        B["mongo-2 · secondary"]
        C["mongo-3 · secondary"]
        A <-->|Native TLS peer traffic| B
        A <-->|Native TLS peer traffic| C
        B <-->|Native TLS peer traffic| C
        HOST["On-demand root-owned helper and systemd · per host"]
        HOST -.-> A
        HOST -.-> B
        HOST -.-> C
    end
    REPO["Official signed APT repos"]
    REPO --> HOST
    OFFSITE[("Independent encrypted backup store")]
    RECOVER["Isolated compatible recovery target"]
    HEART["Independent stale-job checker"]
    DISCORD["Discord webhook · optional"]
    OP -->|SSH to run CLI| CLI
    CORE -->|Verified SSH · OS operations| HOST
    CORE -->|Private TLS · driver and tools reach all members| A & B & C
    APP -->|Private TLS · replica-set seed list| A & B & C
    CORE -->|Encrypt and commit manifest| OFFSITE
    OFFSITE -->|Verified restore| RECOVER
    CORE -.->|Monitor and backup completion signals| HEART
    HEART -->|Independent stale-job alert| DISCORD
    SENDER -->|HTTPS| DISCORD
```

## Paths and identities

| Path | Contract |
|---|---|
| Operator → manager → hosts | Operator logs in to the manager. `ssh2` verifies enrolled host keys before authentication and opens one managed session per target per invocation. Host reads use fixed operations; privileged writes use the constrained [host helper](10-mongodb-installation-and-management.md). |
| Manager and application → MongoDB | In HA, use the official driver and validated private DNS/TLS directly; every client must resolve and reach every advertised member address. For standalone, bind to loopback, use a private SSH forward for management and same-host application access by default. A remote standalone app needs a separately provisioned path. A tunnel to only one replica does not provide topology discovery/failover. |
| Member ↔ member | Native MongoDB traffic over verified TLS on private routes, normally TCP 27017. Same set name, stable per-host DNS/certificate identity and separately provisioned keyfile member authentication. Firewall grants only required peer/client/management traffic. Prefer provider private networking; consider WireGuard only across otherwise disconnected networks. |
| Manager → off-host dependencies | HTTPS to backup storage and, when enabled, Discord and heartbeat service; no inbound product API. Separate DB operator, application, monitor, backup and restore identities from SSH and internal member credentials. |

Use `net.tls.mode: requireTLS` in HA. Verify CA and DNS names even over private networks. Provision certificates, restricted files and allowed routes before deployment; never enable public bind, disable certificate checks, or copy an SSH agent to a member. Example application URI with credentials supplied separately:

```text
mongodb://mongo-1.internal:27017,mongo-2.internal:27017,mongo-3.internal:27017/myapp?replicaSet=prod-rs&authSource=myapp&tls=true&w=majority&retryWrites=true
```

Default to primary reads. Secondary reads are opt-in and can be stale. Majority acknowledgement reduces rollback exposure in normal failover; it does not make every secondary read immediately current. Driver retry applies to eligible operations only, and a timeout can leave a write outcome uncertain. Applications should use idempotency for repeatable business actions.

## Topology lifecycle

1. Preflight three fresh members with a common qualified patch/FCV, correct host trust, peer and management network reachability, verified TLS, headroom, service identities and root-owned helper policy. Enroll immutable deployment/member IDs; never infer membership from an alias. No implicit adoption or conversion of a standalone.
2. Install each member without exposing an unconfigured service. Start with authorization and internal authentication enabled. Initialize the intended set once using a verified direct bootstrap session and the MongoDB localhost exception as documented. After election, create the first administrator on the primary through the qualified local-access path, then connect using authenticated discovery. Preserve candidate credentials and reconcile remotely if acknowledgements are lost. Publish readiness only after one writable primary and two healthy secondaries are verified from the advertised addresses.
3. Only the authoritative manager issues planned topology mutations. Compare intended and observed membership/config version. Replace at most one voting member at a time; add a replacement as a non-voter/non-electable member until caught up, then use a vendor-supported **one voting-member change per normal reconfiguration** procedure. Recheck health and majority before each step. Prevent concurrent backup/restore/maintenance conflicts with the [operation reservation](05-cli-command-specification.md). No forced reconfiguration, automatic disk wipe, or automatic promotion by the manager.

## Failover and incident response

```mermaid
sequenceDiagram
    participant Driver as Application driver
    participant A as Old primary
    participant B as Eligible secondary
    participant C as Voting secondary
    Driver->>A: Write to current primary
    B->>A: Pull oplog changes
    Note over A: Primary fails or loses majority reachability
    B->>C: Request election vote
    C-->>B: Vote yields 2 of 3 votes
    Note over B: Becomes primary if eligible
    Driver->>B: Discover writable primary and resume
    Note over A,B: Returning former primary reconciles and rejoins if safe
```

Members exchange heartbeats and secondaries pull oplog entries from eligible sync sources. Normal elections require a majority of votes and an eligible candidate. One lost voter can leave quorum; two lost voters stop normal elections and sustained primary writes. Recovery may involve rollback of uncommitted divergent writes or operator-led resync if the oplog window was missed. The driver follows normal elections using the same URI; measure the application-visible pause, do not promise a fixed duration. If no majority is reachable, restore connectivity or repair members first. Data corruption and deletions replicate too: use the [disaster recovery runbook](14-backup-and-restore.md), not a failover. Report observed transitions through [monitoring and alerts](28-built-in-monitoring-and-discord-alerts.md).
