# 21 · Delivery plan and production gates

## Build order

| Stage | Deliver and prove |
|---|---|
| 1 · CLI and inventory | Strict TypeScript/ESM, typed Commander handlers and ports, YAML/SQLite, redacted logs, versioned JSON, verified SSH enrollment and read-only facts. Gate: wrong key refused before auth, invalid CLI input causes no remote mutation, output contract stable. |
| 2 · Standalone vertical slice | Root-owned helper, native signed APT, auth bootstrap, database/user operations, lifecycle/config and diagnostics. Start with Ubuntu 24.04 + MongoDB 8.0 `amd64`. Gate: real package hooks respect start inhibition, config expiry restores the verified previous service after CLI death, uninstall preserves data. |
| 3 · Recovery and monitoring | Scoped archive round-trip, independent off-host artifact import, connection/status reporting, durable Discord events, opt-in timers and external heartbeat. Gate: restore and validate an app on a replacement environment with the database hosts **and** the original manager offline. Confirm that monitoring and backups work when Discord is off. |
| 4 · Three-member HA | Private DNS/TLS, controlled bootstrap, topology-aware driver, rolling maintenance, membership changes and failover alerts. Gate: lose a primary with two eligible voters, keep same app URI, measure first successful write. Test no sustained primary on lost quorum, then restore quorum. Qualify the patch/Tools/OS/arch lane and document supported patch procedure before claiming production use. |
| 5 · Expand and harden | Qualify additional package/arch/OS lanes; exercise manager replacement/fencing, app cutover and recovery objectives; lock build and publish immutable artifacts. Ubuntu 26.04 + 8.0 stays a **negative** lane unless official signed packages appear and pass. |

## Tests and distribution

- **Unit and contract:** parsing and allowlists, exact version/origin matching, stable errors, stale plan rejection, role restrictions, metric math and stale/unknown evidence, event dedup and redaction. Dependency-inject clock, state and adapters. No blanket coverage target.
- **Real Ubuntu VMs (CI qualification):** OpenSSH key/agent, exit and SFTP behavior, package/service hooks, auth bootstrap, failure between remote commit and local journal, power loss during config apply, concurrent timer/maintenance reservation, encryption and tested restore, wrong key and missing archive rejection. Containers can exercise MongoDB commands cheaply but don't qualify native APT/systemd. Test both architectures before enabling each tuple. Don't promote based on feed availability alone.
- **Incident drills:** real elections and partitions, not just SSH failure; record member lag and application-visible RTO. Test expired TLS, low disk, no admin fallback, credential canaries, secret permissions, Discord `429`, duplicate acknowledgement loss, disable racing dispatch, missed timers and backup freshness. Measure stream memory and latency with large fixtures and slow consumers.
- **Packaging:** Node.js 26 LTS, strict NodeNext, pinned pnpm in `packageManager`, committed `pnpm-lock.yaml`, `pnpm install --frozen-lockfile`, test packed `pnpm pack` artifact in fresh pnpm/npm installs, publish scoped npm package with `bin:dbpilot` from trusted CI. No install hook changes host or user state. Version CLI outputs, state, helper protocol, backup format and release policy independently. macOS and Linux for local CLI with gated `amd64`/`arm64` artifacts; WSL2 considered after Linux qualification. Review `node:sqlite` release-candidate APIs on the chosen Node patch before adopting them behind a repository port.

## Optional and future technology

| Technology | Add when / decision |
|---|---|
| Private network and DNS, optional WireGuard | Network is an HA prerequisite. Prefer native private networking; add WireGuard only across disconnected networks and retain MongoDB TLS. |
| S3-compatible immutable storage and external heartbeat | Production priorities, after supported providers are qualified. Enforce protected retention and independently exercise key retrieval, missing-job alerting and restore. |
| Ansible | Optional, once Ubuntu host preparation (users, firewall, helper, certificate prerequisites) repeats. Keep one owner for DB lifecycle: `dbpilot`. No required provisioner. |
| Prometheus/Grafana | Optional export for fleet dashboards and longer retention, after SQLite/CLI/Discord proves insufficient. Assign alert ownership to avoid duplicates. |
| PITR | Separate recovery feature only after qualifying Community line/tool compatibility, base backup and continuous gap-aware oplog retention and replay. No fixed RPO/RTO promises. |
| Autoscaling | Future only: start with recommendations; then approval-gated vertical changes or read capacity via non-voting, non-electable secondaries, after workload and restore evidence. Additional replicas do not scale primary write throughput. Sharding would be a separate architecture. |

If autoscaling is later automated, require sustained evidence, cooldowns, budgets, current healthy quorum, backup freshness, fenced single-change execution and post-checks. Refuse on stale data, active recovery or unresolved prior change. Publish scaling proposals/outcomes through the same alerts contract. No Web UI, other DB engines, hosted coordination, Redis, or cloud provisioning dependency in this release plan.
