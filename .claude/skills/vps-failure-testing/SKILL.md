---
name: vps-failure-testing
description: Use when testing dbpilot by hand or automatically on VPS or AWS EC2 servers, simulating crashes, power loss, network splits, full disks or controller loss, or proving failover time, data safety or recovery.
---

# Failure testing on VPS and EC2

dbpilot is tested on real servers: one control VPS plus 1 to 4 database servers. Do not use or start local Docker. Use throwaway servers and fake data only.

Before any destructive command, confirm the hostname and that the server is marked as a test server. The `sysrq` commands below cut power **instantly, without saving anything**.

## Choose the right failure

| To prove | Do | Not enough |
|---|---|---|
| Sudden power loss | `echo o \| sudo tee /proc/sysrq-trigger` (off) or `echo b` (reboot) | EC2 **Stop**: it shuts down cleanly, so MongoDB hands over politely |
| Planned stop | EC2 Stop, or `systemctl stop mongod` | |
| Process crash | `kill -9` on `mongod` | Does not test server loss |
| Network split | nftables drop rules between members, with a timer that removes them | Removing a security group rule: open connections may continue |
| Server destroyed | Terminate the instance | |
| Worker crash | `kill -9` the controller during each step | |

## Failover test

1. Start a writer: numbered documents every 100 ms, `w: "majority"`. Log each number only **after** it is confirmed.
2. **Stop the controller.** Failover must work without dbpilot.
3. Cut power to the primary.
4. Measure from the last confirmed write to the next confirmed write. This is what users feel. Target: 30 s or less in 95% of runs.
5. Compare: every confirmed number exists. Unconfirmed numbers may or may not exist, and both are fine.
6. Start the old primary. It must rejoin and catch up.
7. Start the controller. It must show the new primary.

One pass proves little. The Phase 3 gate is **100** runs.

## Record

Test number, commit, server types and zones, `uname -r`, PSMDB and PBM versions, times, result. Template: `docs/05-human-testing-guide.md`. Report failures and skipped steps plainly.

`t3` servers are fine for function tests, not for speed results.

## Clean up

Remove fault rules, then terminate servers and delete volumes, IPs, test buckets and tokens.
