# 1. Prerequisites

Everything to have ready before building, testing or deploying dbpilot.

Use any VPS provider or AWS EC2. For AWS, read [Testing on AWS EC2](./08-aws-ec2-testing.md) together with this page.

## The servers

```mermaid
flowchart LR
    PC["Your PC<br/>code and browser"]
    CV["Control VPS<br/>dbpilot"]
    subgraph DB["Database VPS servers"]
        A["db1"]
        B["db2"]
        C["db3"]
    end
    S3[("S3 storage<br/>Cloudflare R2")]
    PC -->|"Git, SSH, HTTPS"| CV
    CV -->|"SSH"| DB
    DB -->|"Backups"| S3
```

| Machine | Job |
|---|---|
| **Your PC** | Write code and open the console in a browser. It never manages database servers |
| **Control VPS** | Runs dbpilot all the time, in testing and in production |
| **Database VPS** | Runs MongoDB only |

The control server is always its own VPS. Never run dbpilot on a database server, and never run two controllers for the same database servers. MongoDB, failover and oplog archiving keep running if the control VPS is off.

Use one control VPS for testing and a different one for production.

### Total VPS count

| Goal | Control | Database | Total |
|---|---|---|---|
| Test a single node | 1 | 1 | **2** |
| Test restore to another server | 1 | 2 | **3** |
| Test failover, or run production | 1 | 3 | **4** |
| Test restore beside a running 3-node cluster | 1 | 4 | **5** |

### How many database servers?

| Servers | What you can test | What you cannot |
|---|---|---|
| **1** | Install, TLS, firewall, users, backup, restore. Restoring to a new cluster needs a second server, or wiping the first | Failover |
| **2** | Everything above, plus restore to a separate server and adding a member | Failover. Two nodes need both alive to elect a primary, so losing one stops writes |
| **3** | Everything, including automatic failover and rolling updates | Restore to a separate cluster while the 3-node cluster is running, which needs a fourth server |

### Size and system

| | Database VPS, testing | Database VPS, production | Control VPS |
|---|---|---|---|
| CPU | 2 vCPU | 4 or more vCPU | 2 vCPU |
| Memory | 4 GB | 16 GB or more | 4 GB |
| Disk | 40 GB SSD | Separate SSD volume, at least 2× your data size | 40 GB SSD |
| Data filesystem | ext4 works, with a warning | **XFS** | Any |

These sizes are our starting points, not vendor minimums. Real needs depend on your data and traffic.

Required on every database VPS:

- **Ubuntu 24.04 LTS.** Percona has no packages for 26.04 (checked 2026-12-16).
- **Kernel 6.8.** Kernels 6.19 to 7.0.13 can crash MongoDB, and normal updates can install one of them. Check with `uname -r`. On AWS, follow the [kernel step](./08-aws-ec2-testing.md#step-3-fix-the-kernel-before-installing-mongodb).
- **`amd64` CPU with AVX.** Check with `grep -c avx /proc/cpuinfo`, which must print more than 0. Some cheap VPS plans hide AVX. Percona also publishes `arm64` packages, but dbpilot tests `amd64` first.
- **KVM or another full virtual machine.** Container-based VPS plans (OpenVZ, LXC) do not allow the kernel settings MongoDB needs.
- **A fresh server.** dbpilot refuses a server that already has MongoDB on it.
- **The same provider and region**, with a **private network** between the servers. Use different zones or hosts when available. WireGuard support for servers on different networks arrives in Phase 5.

## Accounts

| Account | Needed for | When |
|---|---|---|
| VPS provider | Database and control servers | Now |
| Cloudflare with R2 enabled | Backup storage. The free tier includes 10 GB | Now |
| A domain on Cloudflare DNS | Your own hostnames | Phase 1 |
| SMTP email service | Alerts | Phase 4 |
| External heartbeat service | Alert when the control server dies | Phase 4 |

**RustFS instead of R2:** RustFS also works for testing, but the database servers must be able to reach it. Run it on a spare VPS in the private network. R2 is simpler.

**Limit every token:** one R2 bucket and one key for each cluster, with read and write on that bucket only. Another bucket and key for the controller. A Cloudflare DNS token for one zone only.

## Network ports

| From | To | Port | Why |
|---|---|---|---|
| Control server | Every database server | TCP 22 | SSH management |
| Database servers | Each other, private network | TCP 27017 | Replication |
| Your application | Every database server | TCP 27017 | Database access |
| Database servers | Internet | TCP 443 | Packages and backups |
| Control VPS | Internet | TCP 443 | Cloudflare DNS, and the build of dbpilot |
| Your browser | Control VPS | TCP 443 | Console. Restrict to VPN or your IP |

The control server reaches MongoDB through its SSH connection, so it needs no other port.

Never open 27017 to `0.0.0.0/0`.

> If your provider has its own firewall, the same rules must be allowed there too. dbpilot manages only the firewall inside each server.

## Tools

| Tool | Version | Your PC | Control VPS | Needed from |
|---|---|---|---|---|
| Git and an SSH client | Any recent | ✅ | ✅ | Phase 0 |
| Node.js | 26 LTS | ✅ for coding | ✅ | Phase 0 |
| pnpm | 12 | ✅ for coding | ✅ | Phase 0 |
| `mongosh` | 2.x | ✅ for tests | | Phase 1 |
| Go | 1.27 | | | `pnpm build` downloads it into the project folder. Install nothing |

Docker is **not** needed, on your PC or on any server. The release installs as a normal systemd service and brings its own Node.js.

## Ready checklist

- [ ] One control VPS with Ubuntu 24.04
- [ ] One or more fresh Ubuntu 24.04 database VPS servers on the same private network
- [ ] SSH key login works, and the user can run `sudo`
- [ ] AVX check passes on every database server
- [ ] One R2 bucket for each database and one for the controller, each with a token limited to it
- [ ] Node.js 26 and pnpm 12 installed on your PC and the control VPS
- [ ] You can open your provider's web console, in case SSH or the firewall locks you out
