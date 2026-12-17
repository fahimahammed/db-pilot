# Phase 3 High Availability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A database runs on three servers and survives the loss of any one of them without dbpilot. dbpilot grows, switches, repairs and, only when a person decides it, recovers such a database.

**Architecture:** MongoDB does every failover itself (D4). Each server of a database is a *member* with its own number, certificate, firewall and name. An operation works on many servers through one combinator, so its saved step list stays the same for one or three servers. dbpilot writes only through the current primary, which it looks for again in every step.

**Tech Stack:** PSMDB 8.0 replica sets, X.509 between members, `replSetReconfig` with one voting change at a time, better-sqlite3, the existing Go helper.

**Spec:** [`dbpilot.md`](../../dbpilot.md): FR-10, FR-11, FR-13, FR-14, FR-16, FR-17, FR-22, FR-23, SEC-4, NFR-2, NFR-3, NFR-9, D4, D5. MongoDB's own procedures are in [`docs/mongodb`](../mongodb).

## Decisions

| Topic | Choice | Why | Rejected |
|---|---|---|---|
| Making three servers at once | Start with one member, then add two the same way as growth does | One path to test. "Caught up before it can vote" is then always true | `rs.initiate` with three members |
| Two servers | The second one holds a live copy without a vote | With two votes, losing *either* server stops writes. That is worse than one server | Two voting members |
| Replacing a member | New one joins, catches up and gets its vote. Then the old one leaves | With an old member that works, there are never fewer than three votes | Remove first |
| Member names | `n1`, `n2`, … A number is never used again | An old DNS answer must never lead to a different server | Reusing the name |
| Several servers in one step | One step does the work on all of them and finishes the others when one is away. "Away" is stronger than "failed" | Saved step lists stay fixed, and an address change still reaches the servers that work | A step for each server |
| Traffic between members | The address on the server's own network interface. The names point there in `/etc/hosts` | FR-22. Applications see public addresses for the same names | Public DNS between members |
| Who may reach port 27017 | Allowed clients, plus the exact addresses of the other members | No helper change, and a removed member is locked out at once | A wide private range |
| Same physical place | Each server has a "location" that a person enters. The same or an unknown one needs a confirmation. The same SSH host key is refused | Providers have no common way to ask for this | Guessing from addresses |
| Record for the current primary | The monitor writes it, outside operations | A Cloudflare outage must not lock the database while it needs repair | An operation for each failover |
| Failover history | Read from MongoDB: election term and time | It also shows elections that happened while dbpilot was off | Only what dbpilot saw |
| Changing the connection limit | One server at a time, the primary last after it stepped down | It needs a restart. All at once would be an outage | All together |
| A server that is gone | Replace, remove and recover can end an operation that waits for it, as "forget" does | Otherwise the lost server would block its own replacement | Clearing the lock by hand |
| Guided recovery | Owner only, typed name, every other member must not answer, and those are locked out *before* the configuration is forced | If an old member returned, two copies would differ | Automatic recovery |
| Restore | Always to one server, which can then grow | A physical restore of one member is already proven code | Restoring to three at once |

## Global Constraints

- One voting change in each reconfiguration. Never one that could leave no majority. An unknown value stops the change.
- Only a person starts a forced reconfiguration. No part of dbpilot suggests it while another server answers.
- One or two servers are never called highly available. Three are, only while all three vote, are healthy and their delay is known.
- A new member votes only after it is `SECONDARY` with at most 10 seconds of delay.
- `check` only reads. A lost connection means unknown.
- Nothing is installed globally. No new npm package. Texts never promise "instant" or "zero downtime".

## Review Focus

1. A failover happens in the middle of an operation: the next step finds the new primary, and nothing runs twice. *(Task 4)*
2. The copy to a new member takes hours, and dbpilot restarts meanwhile: the operation goes on waiting, and the console still shows the members. *(Task 4, 6)*
3. The old primary and the new one both say "primary" for some seconds: dbpilot uses the one with the newer election. *(Task 3)*
4. A server is gone while an operation waits for it: the member can still be replaced. *(Task 5, 7)*
5. A database from Phase 1 or 2 has an older helper: single-server operations send exactly the same arguments as before, and growth says how to update it. *(Task 2, 4)*

## Tasks

### Task 1: Store

**Files:** `packages/store/src/{migrations,cluster-store,server-store}.ts`. **Produces:** `NodeRecord.number`, `NodeRecord.state: 'joining' | 'member' | 'removed'`; `ClusterStore.{members, member, addMember, setNodeState, saveElection, elections}`; `ServerRecord.location`, `ServerStore.setLocation`.

- [x] Migration 5 keeps existing nodes as member 1. Nodes of a database that is still being created are `joining`
- [x] A number is never used twice, and the server of a removed member stays used

### Task 2: Helper

**Files:** `helper/{mongo,backup}.go`. `mongodb.configure` gets optional `hosts: [{ address, hostname }]`. `backup.connect` gets optional `member`.

- [x] Other members' names are written to `/etc/hosts` without a restart; bad names and addresses are refused
- [x] With `member`, only that agent must be ready. Agents of other members may still be missing

### Task 3: Rules and tools

**Files:** `packages/cluster/src/{members,tools,dns}.ts`, a fake replica set in `testing.ts`. **Produces:** `wantedVoters`, `whyNotRemove`, `whyNotChange`, `availability`, `placement`; `Tools.{members, target, primary, onPrimary}`, `each(...)`.

- [x] The fake refuses two voting changes at once, a vote for a member that has not caught up, and writes on a secondary
- [x] `publish` makes the marked records exactly the wanted ones

### Task 4: Create with three, and grow

**Files:** `packages/cluster/src/{member-steps,operations,create,worker}.ts`. **Produces:** operations `create-set`, `grow`.

- [x] Lost connection at every command of both operations
- [x] All existing operations work with three members, also when the primary changes in between

### Task 5: Switchover, replace, remove, recover

**Produces:** operations `switchover`, `replace-member`, `remove-member`, `recover`.

- [x] Refused when it would break the majority. Nothing changed in that case
- [x] Recovery is refused while another member answers, and locks the others out first

### Task 6: Monitor

**Files:** `packages/cluster/src/{metrics,monitor}.ts`. **Produces:** `Health.members`, `Health.availability`, elections, the record of the primary.

- [x] Unknown delay is `null`. A failover is recorded once, with MongoDB's time

### Task 7: API

`POST /api/clusters/:name/{members,switchover,recover}`, `POST …/members/:member/replace`, `DELETE …/members/:member`, `PATCH /api/servers/:name`. `POST /api/clusters` gets `others`.

- [x] Every route has a row in `apps/api/src/__tests__/access.test.ts`. Confirmations are checked on the server

### Task 8: Console

- [x] Servers of a database with state, delay, votes and failovers; growth, switchover, replacement and recovery; browser tests with the accessibility check

### Task 9: Documentation

- [x] Testing guide B3, runbooks R1 and R2, setup guide, EC2 guide, README

## Changed while building

| Change | Why |
|---|---|
| Creating with two servers is refused. A second server can only be added to an existing one | Two servers look safer than they are. Growing to two is allowed because the console then says plainly that it is not highly available |
| Removing the old voter of a two-server database first gives the other one its vote | Otherwise no voting member would be left |
| A replaced or removed server stays "used" | It still holds the data. A new install is the only safe way to reuse it |
| The console's top line names only the version and the servers; the Servers section explains the availability | The same sentence was shown twice |
| `ApiError` carries the error code | The console must tell "confirm the placement" apart from other 422 answers |
| Browser tests cover the screens with one and two servers only | The browser fixtures run every fake server at 127.0.0.1, so a fake replica set cannot tell members apart there. Three servers are covered by the cluster and API tests |

## What only a real server can prove

Elections and their duration, initial sync, TLS between members, 100 forced failovers without a lost confirmed write, and all of it with the controller switched off. The fake replica set knows the rules of MongoDB that are written above. It is not MongoDB. Phase 3 counts as done only after part B3 of the [testing guide](../05-human-testing-guide.md) passed.
