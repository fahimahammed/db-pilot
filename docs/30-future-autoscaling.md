# 30 · Future autoscaling

**Roadmap only.** The [replica-set design](28-remote-management-replica-set-and-recovery.md) uses three fixed voting, data-bearing members. The [built-in monitor](29-built-in-monitoring-and-discord-alerts.md) observes and alerts; it has no authority to provision hosts, change membership, resize services or move data.

## What could scale

| Need | Candidate future capability | Constraint |
|---|---|---|
| More CPU, memory or storage | Vertical resize or disk expansion with provider/OS-specific checks | Validate filesystem, free-space, rollback and restart behavior; perform one disruption at a time. Disk shrinking is out of scope. |
| More capacity for eligible reads | Add non-voting, non-electable data-bearing secondary nodes; qualify driver read preference/tags | Secondaries can serve stale reads; initial sync consumes I/O, bandwidth and oplog headroom. Preserve the original three-voter quorum and remove capacity only when read routing and health allow it. |
| More write throughput | Consider sharding as a separate architecture | Adding a replica does not distribute primary writes. Sharding adds routing, placement and recovery requirements beyond this roadmap. |

Start with recommendations and plan-only output. After topology, monitoring and backup/restore are proven, add explicitly approved manual execution; only then consider bounded automatic execution with an allowlisted target, cost and capacity ceilings. A future policy should use sustained load and capacity trends, hysteresis, cooldowns, maintenance windows and operator override. It must stop on stale metrics, no quorum, active recovery, pending initial sync, package mismatch, insufficient backup freshness or ambiguous operation state.

```mermaid
flowchart LR
    Metrics["Verified capacity trends"] --> Policy["Future scaling policy · budget and cooldown"]
    Policy --> Plan["Explainable scaling plan"]
    Plan --> Gate{"Approval and topology safety checks"}
    Gate -->|Pass| Change["Apply one scoped capacity change"]
    Gate -->|Blocked| Event["Record event and notify if enabled"]
    Change --> Verify["Verify health and capacity"]
    Verify --> Event
```

Emit `scaling.recommended`, `scaling.blocked`, `scaling.started`, `scaling.succeeded`, `scaling.failed` and `scaling.unknown` through the same event contract; honor existing Discord switches. Before enabling execution, prove no action on stale telemetry and no loss of quorum during retries, provider failures, or interrupted initial sync. Provider APIs, automated scale-down and unattended scaling are future dependencies, not part of the current plan.
