# Full `dbpilot` architecture

This view details the **standalone** CLI, local state, SSH and privilege boundaries, MongoDB traffic, backup data paths and release dependencies. For the remote manager, native replica set, manager-side timers and Discord delivery, see the [production architecture](../28-remote-management-replica-set-and-recovery.md). A host-side backup timer in this standalone drawing is an optional variation; managed production scheduling runs on the manager. See the [architecture review](../26-architecture-review.md) for release gates and the [editable Mermaid file](full-architecture.mmd) for diagram source.

```mermaid
flowchart TB
    Operator["Operator or CI automation"]
    Admin["Authorized host administrator and DBA"]
    Clients["Application clients on the host or via an approved external tunnel"]

    subgraph LOCAL["Operator machine — one dbpilot process per invocation"]
        CLI["Commander commands and Zod input validation"]
        UX["Text and JSON results · NDJSON streams · exit status"]
        OPS["Operation coordinator · preflight · plan · confirm · verify · reconcile"]

        subgraph CORE["Core use cases"]
            HOST["Server inventory · compatibility · Linux facts"]
            LIFE["MongoDB install · lifecycle · configuration"]
            DATA["Database and user management"]
            OBS["Metrics · logs · health · diagnostics"]
            BACKUP["Backup · restore · archive catalog · schedule"]
        end

        subgraph ADAPTERS["Local adapters"]
            EXEC["Typed operation registry and remote execution adapter"]
            DRIVER["MongoDB Node.js driver · authenticated BSON"]
            CRYPTO["Backup stream adapter · age encrypt and decrypt"]
            SSH["ssh2 · pinned host verification · exec · SFTP · forwarding"]
        end

        subgraph STATE["Local state and trust"]
            YAML["Config and inventory YAML · endpoint pins · credential references"]
            POLICY["Versioned compatibility policy · qualified patches and origins"]
            SQL[("SQLite · operation history and backup index")]
            LOG["Pino · bounded sanitized operation logs"]
            SECRETS["SSH agent or key reference · credential provider · decrypt identity"]
            LOCALBK[("Encrypted local archives and manifests")]
        end
    end

    subgraph REMOTE["One representative Ubuntu 24.04 / 26.04 host — repeated independently per alias"]
        SSHD["OpenSSH · expected host key · unprivileged login"]
        READ["Fixed probes · procfs · mount facts · journal · MongoDB log"]
        FWD["Scoped forwarding to MongoDB loopback endpoint"]
        SFTP["Restricted transfer and staging paths"]
        HELPER["Admin-provisioned root-owned helper · versioned operations · host lock"]
        RECEIPT[("Durable phase receipts · managed deployment identity · config snapshots")]
        APT["APT · Signed-By keyring · exact qualified transactions"]
        CONFIG["Managed mongod.conf · loopback · authorization · optional verified TLS"]
        SYSTEMD["systemd · mongod.service"]
        MONGO["MongoDB Community 8.0 or 9.0 · standalone · role-based access"]
        DBFILES[("WiredTiger data and MongoDB logs")]
        MANUAL["Manual MongoDB Database Tools · scoped runtime credentials"]
        TIMER["Optional systemd timer · explicit opt-in"]
        JOB["Backup oneshot · dedicated UID · encrypted systemd credential"]
        LOCK["Shared manual and scheduled backup exclusion"]
        REMOTEBK[("Encrypted host archives and manifests")]
    end

    subgraph RELEASE["Build and external dependencies"]
        CI["pnpm frozen lockfile · Vitest · Ubuntu qualification VMs"]
        NPM["npm registry · dbpilot CLI package"]
        REPOS["Official MongoDB and Ubuntu APT repositories"]
    end

    Operator --> CLI
    CLI --> OPS
    CLI --> UX
    OPS --> UX
    UX --> Operator
    OPS --> HOST & LIFE & DATA & OBS & BACKUP
    OPS -->|Intent, outcome and reconciliation| SQL
    OPS -->|Sanitized events| LOG
    HOST --> YAML & POLICY & EXEC
    LIFE --> POLICY & EXEC & DRIVER
    DATA --> DRIVER
    OBS --> EXEC & DRIVER
    BACKUP --> EXEC & CRYPTO & SQL
    CRYPTO <-->|Ciphertext and manifest| LOCALBK
    CRYPTO -->|Archive streams| SSH
    EXEC --> SSH
    DRIVER -->|Local loopback proxy| SSH
    YAML -.->|Expected endpoint and key| SSH
    SECRETS -.-> SSH & DRIVER & CRYPTO

    SSH <-->|Verified SSH transport| SSHD
    SSHD -->|Non-PTY exec| READ
    SSHD -->|Fixed noninteractive sudo entrypoint| HELPER
    SSHD -->|Restricted forwarding| FWD
    SSHD <-->|SFTP| SFTP
    SSHD <-->|Manual archive streams| MANUAL
    FWD <-->|BSON on loopback| MONGO
    SFTP <-->|Finalized ciphertext| REMOTEBK
    HELPER --> RECEIPT & APT & CONFIG & SYSTEMD
    HELPER -->|Install or disable approved units| TIMER
    APT -->|Install qualified packages| SYSTEMD
    CONFIG --> MONGO
    SYSTEMD -->|Native service lifecycle| MONGO
    MONGO --> DBFILES
    DBFILES -->|Read-only log source| READ
    MANUAL <-->|Scoped dump or restore| MONGO
    MANUAL -->|Remote destination with age| REMOTEBK
    MANUAL --> LOCK
    TIMER --> JOB
    JOB --> LOCK
    JOB -->|Scoped logical dump| MONGO
    JOB -->|Encrypt and commit| REMOTEBK
    Clients -->|Independent authenticated access| MONGO

    Admin -.->|Provision helper and host policy| HELPER
    Admin -.->|Provision service identities| MONGO
    Admin -.->|Provision encrypted schedule credential| JOB
    CI -.->|Publish qualified CLI artifact| NPM
    CI -.->|Generate qualification evidence| POLICY
    NPM -.->|Install CLI| CLI
    REPOS -->|Signed metadata and packages| APT
```

### Reading the diagram

- **Host operations:** The local coordinator plans and journals writes. Read-only SSH commands use fixed probes; privileged changes require the admin-provisioned helper. Receipts record remote state and support reconciliation after interruption.
- **Database operations:** The local driver sends authenticated BSON through a scoped SSH forward to MongoDB's loopback interface. Application connections are independently provisioned, as discussed in the [review](../26-architecture-review.md#release-blockers).
- **Backups:** A manual backup can encrypt on the operator machine or store encrypted artifacts on the host. The systemd timer invokes a one-shot dump with its own identity. Restore decryption stays on the operator machine; archive contents travel over verified SSH into the remote restore tool.
- **Release path:** pnpm, tests and qualification VMs build the CLI and provide compatibility evidence. The npm registry distributes the CLI; APT repositories supply server packages. Neither is a hosted runtime control plane.
