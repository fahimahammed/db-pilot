# 16 · Logs and diagnostics

`core/diagnostics` aggregates small typed checks. Logs adapter reads `journalctl` for selected system events or `mongod.service` with fixed unit and bounded `--lines` (100 default, 1000 max) and parsed `--since`; disable pager and colors. MongoDB default package writes a separate file: service journal covers unit lifecycle, and allowlisted file read/follow covers engine logs. For engine file follow, track inode/rename and indicate gaps on rotation/truncation; do not expose arbitrary paths or forward raw bytes to terminal. For journald follow, track cursor in memory and never silently resume with duplicate or missing events. Backpressure and line/byte bounds apply; JSON follow emits NDJSON. Return unavailable on insufficient access; a scoped reader may be needed as broad journal membership exposes other services.

| Check group | Observations | Operator advice |
|---|---|---|
| Local `doctor` | Node version, data directory/owner/modes, schema, lock writability, credential provider/SSH agent, optional backup dependencies for chosen paths | Fix only the failing capability; this command does not install packages |
| Remote identity/platform | Host-key status, SSH auth, Ubuntu release/codename, arch, boot ID, relevant CPU and required capabilities | Resolve identity via [SSH trust](09-ssh-architecture.md) and vendor [matrix](11-mongodb-installation-and-management.md) |
| MongoDB | systemd state, recent failed transitions, effective version/FCV, expected port, authenticated socket, config hash and paths/modes | Refuse to infer DB health from unit state or unrelated listeners |
| Resources | Mount capacity and inodes, selected I/O error indications from bounded journal records if authorized | Report `unknown` without evidence of physical disk health; SMART probes are optional external diagnostics |
| Recovery | Recent operation failure/unknown state, backup freshness, last scheduled result and next trigger | Offer inspect/reconcile; no automatically uploaded report |

Diagnostics output contains severity (`ok`, `warning`, `critical`, `unavailable`), stable code, timestamp, observed fact and hint. Human and JSON renderers use only allowlisted fields. Treat log content as sensitive: strip controls and redact parsed known sensitive fields, never persist raw excerpts to operation history; diagnostics use summaries only. Unrecognized or unstructured lines that cannot be safely displayed may be suppressed with a count. Test log rotation, permissions, invalid timestamp, disconnect/follow cancellation and secrets spanning chunks.
