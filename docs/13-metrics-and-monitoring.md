# 13 · Metrics and monitoring

Collect only requested metrics under `core/metrics`; `adapters/ubuntu` obtains bounded `/proc` snapshots and mount facts in one remote step; `adapters/mongo` issues a version-tested minimal `serverStatus` for `connections`, `opcounters`, memory and process uptime. Request only needed sections where supported and trim before returning. Use separate `clusterMonitor` identity on `admin`; host facts generally need no sudo. `dbStats` uses app/database grants and is on-demand. Service state is `systemctl show`, separate from authenticated Mongo availability.

| Measure | Source and calculation |
|---|---|
| CPU usage % | `/proc/stat` aggregate `cpu`; total sums user, nice, system, idle, iowait, irq, softirq, steal; skip guest counters (already included). Use `100 × (Δtotal − Δidle − Δiowait)/Δtotal`. Treat iowait as nonbusy by convention; handle decreasing counters as invalid. |
| Memory bytes | `/proc/meminfo`: total, available, used = total − `MemAvailable`; report `MemFree` separately if needed. Convert kernel kB to bytes. |
| Disk capacity/inodes | `df` in fixed locale for root, MongoDB data and backup paths that exist; stable mount/device identity, report available and utilization as provided (reserved blocks affect totals). |
| Disk I/O rates | Per physical/selected block device `/proc/diskstats`: Δ read/write sectors × 512 / elapsed seconds, Δ completed operations / elapsed seconds; avoid summing partitions and backing disks together. `iostat` useful cross-check, optional. |
| Network cumulative/rates | `/proc/net/dev` per interface RX/TX bytes, Δbytes/elapsed seconds; exclude `lo` by default, list interfaces without summing virtual and physical NICs. |
| Uptime and load | `/proc/uptime`, `/proc/loadavg`; elapsed seconds, 1/5/15 minute load averages. |
| Mongo gauges | Connections current/available, process resident/virtual memory with units, uptime; show only fields actually present. |
| Mongo operations | Δ selected `opcounters` insert/query/update/delete/getmore/command per interval; report individual rates and optional sum labeled "opcounters/s", not QPS or documents/s. Exclude replication counters. |

Use BigInt for cumulative counters, decimal strings in JSON when necessary. Compare snapshots with boot ID and device/interface identity; Mongo counters also require stable server invocation/process and monotonic uptime. Use host uptime deltas when available for Linux, local monotonic capture midpoints for Mongo; no wall clock subtraction. On missing values, first sample, counter reset, restart, expired sampling window or nonpositive interval, emit `{value:null,reason:"warming_up|missing|permission_denied|reset|timeout|unsupported"}` with actual single reason and a timestamp. Rate commands take two samples one second apart; watch defaults to 5 s, configurable 2–60 s, no overlapping polls. Back off transient failures within 30 s and mark stale data explicitly. Stop on trust or authentication errors. [Flow](diagrams/metrics-collection-flow.mmd).

```text
production-01 · Ubuntu 24.04 · uptime 12d 4h · sampled 12:00:05Z
CPU 24.5%   RAM 6.2 / 16 GiB   Data disk 85 / 200 GiB
Disk I/O — unavailable (warming up)   eth0 ↓ 1.2 MiB/s ↑ 0.4 MiB/s
MongoDB running · 45 connections · 128 opcounters/s · HEALTHY
```

Watch renders bounded frames on stdout TTY, emits NDJSON otherwise in JSON mode, and appends text snapshots in non-TTY text mode. Restore cursor and cancel timers/sockets on Ctrl+C. Do not retain standalone watch history by default: 5 s sampling produces 17,280 rows/host/day; ~17 MB/host/day at a hypothetical 1 KB/sample before index overhead. The [built-in monitoring extension](28-built-in-monitoring-and-discord-alerts.md) reuses these probes with slower scheduled sampling, bounded SQLite history, connection checks and optional Discord notifications. Prometheus/time-series storage can serve longer retention or multiple operators later. Test fixtures for deltas, units, resets, skipped intervals, down hosts, permission and width handling.
