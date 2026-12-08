# 22 · Risks and mitigations

| Risk | Impact | Mitigation, owner and release signal |
|---|---|---|
| Vendor support and native package index differ | High | `mongodb/compatibility`: validate each tuple and patch against repo policy and CI; block 26.04 + 8.0 until packages and evidence exist |
| Helper becomes a broad escalation path | Critical | `adapters/ubuntu`: fixed-argv entrypoint, root-owned code, restrictive paths and typed stdin. Independent audit before allowing write operations |
| First-contact key or bootstrap mistake | High | SSH+Mongo adapters: out-of-band key match and authorized loopback bootstrap on trusted host; prove no external listener and confirm authenticated account |
| APT interruption or restart lockout | High | Operations: durable receipts, retained config and explicit qualification of hooks/rollback, no unsafe retry; verify in disposable VMs |
| Logical dump unexpectedly inconsistent | High | Backup: accurate consistency label, documented write/DDL fence and isolated recovery drills; SLA measured per workload |
| Loss of decrypt keys or host-local backups | High | Backup/operations: external key availability, independent off-host ciphertext copy and periodic restore rehearsal |
| Duplicate aliases/concurrent operators | High | Inventory/operations: host-side lock for privileged writes; recheck host identity and desired state, explicit maintenance fencing for DB operations |
| Credential leakage via logs/processes | High | Security owner: narrow secret providers, no password args/env, short-lived restricted files, redaction canaries and negative tests |
| Dependency, VM or platform drift | Medium | Release engineering: locked deps, signed repo/published provenance, CI matrix and fresh metadata checks per release |
| Watch overhead and slow CI streams | Medium | Metrics/SSH: bounded samples and queues, backpressure, instrument p95 and RSS; no background historical collection |

Track risks with owner, evidence link and status per release. An unresolved critical/high gate blocks the affected capability; documentation alone is not proof of mitigation.
