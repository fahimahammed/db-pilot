---
name: replica-set-operations
description: Use when dbpilot creates, grows, shrinks or repairs a replica set, replaces a member, switches the primary, runs rolling updates, or when quorum is lost, writes stop, there is no primary, or someone suggests rs.reconfig with force.
---

# Replica set operations

**Never make a change that could leave the cluster without a majority. Never force one automatically.**

## Before any change

All voters healthy, lag low and known, a recent backup, no other active operation. If a value is unknown, stop.

## Add a member

1. Same PSMDB patch and feature version, with TLS and firewall ready on **both** sides.
2. `rs.add({ host, priority: 0, votes: 0 })`
3. Wait for `SECONDARY` and low lag.
4. Raise to `votes: 1, priority: 1`, as **one voting change per reconfig**.
5. Verify from every member, then start the next one.

Growing from 1 to 3 passes through 2 voters, where losing **either** node stops writes. So: add both new members without votes, wait until **both** have caught up, give the second member its vote, confirm it is healthy, then immediately give the third its vote in a separate reconfig. Never show 1 or 2 nodes as highly available.

## Replace or remove

Add the replacement and let it catch up **before** removing the old member, if the old one still works. Never drop below a healthy majority.

## Switchover and rolling update

**Switchover only:** confirm a healthy, caught-up secondary, then `rs.stepDown()`. Nothing is restarted.

**Rolling update:** secondaries first, one at a time. Then `rs.stepDown()`, then the old primary. Stop at the first unhealthy node and leave the others alone. Expect one short write pause, and say so.

## Majority lost (2 of 3 down)

Writes stopping is correct behaviour. In this order:

1. Bring back **either** missing node. The cluster then repairs itself.
2. Only if **both are permanently destroyed**: show the operator the survivor's last write time, the end of the backup window, and the possible data loss.
3. The operator chooses guided recovery or restore, with typed confirmation, after proving that the old nodes cannot return.

Code and agents do **not** run `rs.reconfig(..., { force: true })` on their own, and do not offer it as a ready command. Explain the choice and wait for the operator.

| Excuse | Reality |
|---|---|
| "Production is down, force it now" | If the old nodes return, two copies have diverged |
| "The nodes look dead" | Unreachable is not destroyed. Check the provider's console |
| "I'll take a backup first" | It does not bring back writes that only the others had |

## Promises

Confirmed writes are safe only with `w: "majority"`. MongoDB documents up to about 12 s for a typical election, so never promise "instant" or "zero downtime".
