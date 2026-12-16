---
name: linux-administration
description: Use when preparing or checking Ubuntu servers for dbpilot, writing preflight checks, handling kernels, apt packages, systemd units, XFS volumes or sysctl, or when uname -r shows 6.19, 7.0 or an aws or hwe kernel.
---

# Ubuntu servers for dbpilot

Target: Ubuntu **24.04** on `amd64` with kernel **6.8**. Percona has no packages for 26.04 (checked 2026-12-16).

## Kernel: block, do not warn

MongoDB warns that kernels **6.19 to 7.0.13 can crash it**. A smoke test that passes does not make such a kernel safe.

| `uname -r` | Action |
|---|---|
| 6.8.x | Continue, and keep it there |
| 6.19 to 7.0.13, including every `7.0.0-*-aws` and `7.0.0-*-generic` | **Block.** Do not install or start MongoDB |
| Other or unreadable | Block until tested |

| Server | Package that stays on 6.8 | Package that moves to 7.0 |
|---|---|---|
| AWS EC2 | `linux-aws-lts-24.04` | `linux-aws` |
| Other VPS | `linux-generic`, `linux-virtual` | `linux-generic-hwe-24.04` |

`linux-aws` is **not** the fix on EC2. It is what installs 7.0. Follow the steps in `docs/08-aws-ec2-testing.md`, step 3.

Also check which kernel will start after the **next** reboot, not only the running one.

## Data disk

XFS on its own volume, mounted by UUID at `/var/lib/mongodb`. `mongod` needs `RequiresMountsFor=/var/lib/mongodb`, so that it never starts on an empty folder. Before formatting, prove that the device is empty with `lsblk -f` and `wipefs -n`.

## systemd

- Use drop-ins, not edits to packaged units. Run `daemon-reload` afterwards.
- Never set `Restart=always` or `on-success` on `mongod` or `pbm-agent`. It breaks physical restore.
- `active` does not mean the database is ready.

## apt

- `apt-get` with `DEBIAN_FRONTEND=noninteractive` and an exact version.
- Wait for the dpkg lock. Never delete it or kill apt.
- Never run a general `upgrade` as part of another task.
- Unattended security updates must not move the kernel, PSMDB or PBM.

## Reading facts

- Use fixed commands with machine-readable output and a timeout.
- Missing or strange output blocks preflight with the fact's name.
- CPU use needs two samples. Load average is not a percentage. Use `MemAvailable`, not free memory.
