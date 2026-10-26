# 20 · Testing strategy

Tests verify observable operator guarantees. Use fake clock, transport and db command ports for branching; use real Ubuntu OpenSSH, systemd, APT and MongoDB for transport/package semantics. Disposable VMs with snapshot reset, trusted generated host keys, isolated network, synthetic data and a recorded resource cleanup owner. Containers may cover fast driver tests, but cannot qualify systemd/APT or hardware.

| Suite | Verify |
|---|---|
| Unit (Vitest) | Commander routing/exit codes, schema and allowlists, OS/CPU facts, numeric patch and package origin checks, atomic plan hashes, step transitions, metric resets/byte math, archive metadata, bounded sanitized formatters and abort logic |
| Adapter integration | Real SSH key failure before auth, stdout/stderr/exit semantics, SFTP permissions and failures, forwarding and TLS identity, Linux parsing, driver command visibility, SQLite locked/migrations, encryption/decryption and stream failure |
| Lifecycle integration | Signed APT and service mask behavior, first-user bootstrap, exact package dependencies, drift/refusal, config restart/rollback, package removal preserving data, systemd timer catch-up and credentials |
| Defensive/security regression | Invalid option/path/control-character inputs, untrusted/incompatible config, helper scope violations, credential canaries, forbidden port exposure, confirmation and unattended behavior. Assert refused writes have zero effects. |
| Resilience/performance | Kill/disconnect around remote commit, reboot, ENOSPC, dpkg lock, output backpressure, stream interruption, signal cleanup and startup/RSS budgets |

### Qualification matrix

| Tuple | Release lane (both `amd64` and `arm64`) |
|---|---|
| Ubuntu 24.04 / MongoDB 8.0 | Positive lane once exact patch is approved; repeat at each patch update |
| Ubuntu 24.04 / MongoDB 9.0 | Positive lane once exact patch is approved |
| Ubuntu 26.04 / MongoDB 8.0 | Negative lane checks preflight refusal without package/host mutation. Convert to positive only when official signed eligible packages exist and pass qualification. |
| Ubuntu 26.04 / MongoDB 9.0 | Positive lane for qualified patch ≥9.0.4; negative test below floor |

Positive E2E: initialize → register with out-of-band pin → test SSH/Ubuntu → plan exact install → apply and check authenticated health → create initial collection and scoped app identity → insert/read synthetic data with that identity → capture interval metrics → back up encrypted artifact → restore to empty rehearsal DB and compare documents/indexes → verify timer if enabled → disable timer, uninstall, confirm data retained and remove alias. Run the full path for every enabled tuple, including distinct x86 and arm jobs; include identity and services after reboot. Negative fixtures cover old versions and unsupported host combinations without invoking package mutation. Record UTC date, VM image/arch, patch+tools versions, package key/suite, toolchain, result and restore/backup timings as release evidence. Unit and integration suites run on normal PRs; signed repository and VM qualification on scheduled and release workflows.
