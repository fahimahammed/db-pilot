# 3. Implementation plan

The roadmap for the whole product. Requirement IDs such as FR-10 are defined in [`dbpilot.md`](../dbpilot.md).

## How we plan

Each phase is split into slices. A slice gets its own task-by-task plan in [`plans/`](./plans/) just before it is built. Later slices stay at roadmap level because earlier results will change them.

Approaches considered:

| Approach | Result |
|---|---|
| Detailed steps for every phase now | Rejected. Later details would be guesses |
| Roadmap only | Rejected. Nobody could start building |
| **Roadmap for everything, detailed plan for the next slice** | Chosen |

```mermaid
flowchart TD
    T["Part A trial by hand<br/>backup and restore on a VPS"] --> A["0A State, operations, SSH"]
    A --> B["0B API, login, roles, audit"]
    B --> C["0C Console shell"]
    C --> D["1A Server helper and MongoDB install"]
    D --> E["1B TLS, firewall, users"]
    E --> F["1C DNS and basic metrics"]
    F --> G["2A Storage and backups"]
    G --> H["2B Restore and controller recovery"]
    H --> I["3A Three-node clusters"]
    I --> J["3B Failover, replace, recover"]
    J --> K["4 Production release"]
    K --> L["5 Migration and scaling"]
    L --> M["6 Automation"]
```

## Before any code: trial by hand

Do [Part A of the testing guide](./05-human-testing-guide.md). It proves that Percona Server, Percona Backup and R2 can restore to a chosen second. If it fails, decisions D1 and D2 must change, and it is much cheaper to learn that now.

## Phase 0: Foundation

| Slice | Work | Requirements | Done when |
|---|---|---|---|
| **0A** | Workspace, SQLite, operation engine, pinned SSH, preflight, small developer CLI | FR-06, FR-07, NFR-9 | Your VPS is added and checked, and a changed host key is refused |
| **0B** | API, owner setup, 2FA, roles, API tokens, audit log, secret encryption | FR-02, FR-03, FR-04 (API), SEC-1, SEC-6 | Every route is tested with every role |
| **0C** | Console: login, servers page, live operation page | FR-06, NFR-10 | A server can be added from the browser |

Detailed plan for 0A: [Phase 0A build plan](./plans/2026-12-16-phase-0a-foundation.md).

Detailed plan for 0B: [Phase 0B build plan](./plans/2026-12-16-phase-0b-api-and-access.md).

Detailed plan for 0C: [Phase 0C build plan](./plans/2026-12-16-phase-0c-web-console.md).

**Gate:** wrong host key refused, and the worker can be killed at any step and resumes safely.

## Phase 1: Single node · needs 1 VPS

| Slice | Work | Requirements | Done when |
|---|---|---|---|
| **1A** | Go helper with a fixed operation list, keeping the kernel on 6.8, OS tuning, Percona install, one-member replica set | FR-12, SEC-3, D3 | A fresh VPS becomes a healthy database from one action |
| **1B** | Private CA, TLS, nftables, databases, users, pool sizing | FR-18, FR-20, FR-21, FR-24, FR-25, SEC-4, SEC-5, SEC-8 | An allowed client connects, and every other client is blocked |
| **1C** | Cloudflare records, basic metrics, dump import | FR-23, FR-40, FR-63 | An app connects with the `mongodb+srv` address |

Order inside 1B matters: the firewall and login must be active **before** MongoDB listens on a network address.

Firewall changes must undo themselves after 60 seconds unless dbpilot reconnects and confirms. This prevents locking yourself out of a VPS.

Detailed plan: [Phase 1 build plan](./plans/2026-12-16-phase-1-single-node.md). Metrics show current values only. History and charts come with Phase 4.

**Gate:** a test app connects from an allowed IP and is blocked from any other.

## Phase 2: Backup and recovery · needs 2 VPS

| Slice | Work | Requirements | Done when |
|---|---|---|---|
| **2A** | R2 and S3 storage, schedules, manual backup, oplog archiving, gap detection, delete protection | FR-30, FR-31, FR-32, FR-35, SEC-7 | The console shows a correct restorable window |
| **2B** | Restore to a new cluster, manual drill, controller backup and recovery | FR-05, FR-33, FR-34 (manual) | Restore works with the original servers and controller gone |

Detailed plan: [Phase 2 build plan](./plans/2026-12-16-phase-2-backup-and-recovery.md). Problems are shown in the console. Email alerts come with Phase 4.

**Gate:** the marker test passes. Data written before the chosen second is present, and data written after it is absent.

## Phase 3: High availability · needs 3 VPS, 4 for restore tests

| Slice | Work | Requirements | Done when |
|---|---|---|---|
| **3A** | Three-node creation, growth from one to three, placement checks | FR-10, FR-11, FR-14, FR-22 (private network) | New members catch up before they can vote |
| **3B** | Failover tracking, switchover, member replacement, guided recovery | FR-13, FR-16, FR-17 | 100 forced failovers pass |

Detailed plan: [Phase 3 build plan](./plans/2026-12-16-phase-3-high-availability.md). Built and tested against simulated servers only. The gate needs real servers.

**Gate:** 100 forced failovers with no loss of majority-acknowledged writes, with the controller switched off.

## Phase 4: Production release

| Work | Requirements |
|---|---|
| Logs, full alerts, external heartbeat | FR-41, FR-42, FR-43 |
| Rolling updates in a weekly window | FR-70 |
| One-command install, self-update and rollback | FR-01, FR-72 |
| Signed releases, load tests, outside security review | SEC-9, SEC-10, NFR-1 to NFR-8 |

Detailed plan: [Phase 4 build plan](./plans/2026-12-17-phase-4-production-release.md). Logs, alerts, heartbeat, patch updates, signed releases, the installer and self-update are built and tested against simulated servers and a fake root folder only. Load tests and the outside security review are not done.

**Gate:** all P0 items pass, no critical security findings are open, and a 30-day trial runs cleanly.

## Phase 5: Migration and scaling

| Work | Requirements |
|---|---|
| Live migration with guided cutover | FR-60, FR-61, FR-62 |
| Read-only nodes, WireGuard, one VPS provider API | FR-08, FR-15, FR-22 |
| Scaling advice and approved scaling | FR-50, FR-51 |
| CLI, webhooks, slow queries, scheduled drills, major upgrades, Vault or KMIP | FR-04 (CLI), FR-34, FR-44, FR-45, FR-71, SEC-8 |

**Gate:** a live workload moves from Atlas with a measured write pause.

## Phase 6: Automation

Automatic scaling (FR-52), multi-region clusters, more providers and newer MongoDB versions.

**Gate:** fault tests show that automation stops whenever a cluster is not healthy. Public hosting also needs the legal review from decision D10.

## Definition of done for every slice

- [ ] Tests were written first and pass
- [ ] Tested by hand on a real VPS using the [testing guide](./05-human-testing-guide.md)
- [ ] Interrupting it halfway is safe
- [ ] No secret appears in logs, errors or the audit log
- [ ] Documents are updated, including removing *target* labels that no longer apply
- [ ] Code is reviewed

Dates are missing on purpose. Set them after slice 0A shows your real speed.
