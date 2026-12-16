---
name: mongodb-dba
description: Use when installing, configuring or upgrading MongoDB for dbpilot, choosing a MongoDB version or package, editing mongod.conf, creating database users, sizing connection pools, or checking database health.
---

# MongoDB in dbpilot

**Install Percona Server for MongoDB (PSMDB) 8.0, not `mongodb-org`.** Physical backups with Percona Backup work only on PSMDB. Installing Community breaks point-in-time recovery as dbpilot designs it.

## Versions

| Version | Status |
|---|---|
| PSMDB 8.0 | Default. Exact patch pinned from the tested list |
| 8.3 | Not offered until dbpilot's release tests pass |
| 9.0 | Not offered. Percona had no release on 2026-12-16. Recheck its lifecycle page |
| 7.0 and older | Migration source only |

```bash
sudo percona-release enable psmdb-80 release
sudo percona-release enable pbm release
sudo apt-get update
apt-cache madison percona-server-mongodb     # choose the tested patch
```

Pin every `percona-server-mongodb*` package to the same version and hold it. The package starts `mongod` by itself after install. Prevent it: before installing, create an executable `/usr/sbin/policy-rc.d` containing `#!/bin/sh` and `exit 101`. Afterwards **always** remove it, confirm that `mongod` is not running, and start it only once configuration, login and firewall are ready.

## Configuration

- Always a replica set, even with one node. Backup needs it, and it can grow later.
- `authorization: enabled`, plus member authentication, before any network address is added to `bindIp`.
- `net.tls.mode: requireTLS`.
- Transparent Huge Pages **enabled** for 8.0 and newer, because its memory allocator depends on them. The Percona 8.0 package already does this when `mongod` starts, so dbpilot adds nothing. Read `/sys/kernel/mm/transparent_hugepage/enabled` back after a reboot. Guides that disable it are for 7.0 and earlier.
- Change `mongod.conf` by parsing the YAML, never with `sed`.

## Users

| User | Roles |
|---|---|
| Application | `readWrite` on its own database only |
| Monitoring | `clusterMonitor` |
| Backup | PBM's documented roles, including its broad `pbmAnyAction` |
| Admin | Used by dbpilot only, never given to an application |

## Connection pools

Pools live in each driver. MongoDB needs no PgBouncer-style proxy. Keep `maxPoolSize × app instances` below 80% of the connection limit.

## Healthy means

`ping` works after login, the role is `PRIMARY` or `SECONDARY`, lag is known and low, and a majority is reachable. A running systemd service alone proves nothing.

Related: `replica-set-operations`, `backup-recovery`, `linux-administration`.
