# 01 · Product overview

`dbpilot` gives infrastructure operators one terminal interface for preparing existing Ubuntu hosts, deploying MongoDB, diagnosing service problems and recovering application data. The laptop or automation runner is the orchestrator; the database and scheduled jobs remain usable when it disconnects. Target the operator who can arrange authorized SSH access and a maintenance window. Application developers consume connection profiles and scoped database accounts; automation consumes stable JSON and exit codes.

| Job to be done | Implementation owner | Successful outcome | Failure behavior |
|---|---|---|---|
| Register an existing host | `core/server` | Verified SSH host key and unique local alias | No inventory record on failed identity or authentication |
| Prepare a deployment | `core/mongodb` | Compatible package installed, authorized loopback service verified | Explicit blocker or recoverable operation ID |
| Investigate an incident | `core/diagnostics`, `core/metrics` | Fresh observations with separate SSH, service and DB states | Missing data stays unavailable; errors point to next checks |
| Create app access | `core/database` | Database materialized and scoped user checked | No secret output; verify before repeating uncertain writes |
| Protect and restore data | `core/backup` | Verified archive and rehearsal against an empty target DB | Incomplete artifacts never look complete; partial restore reported |

Operator journey: `init` → `server add` → `mongodb compatibility` → `mongodb install` → `database create` → `database user create` → `metrics watch` → `backup create` → isolated `backup restore`. Use a verified host key, access-controlled credentials and explicit consent before disruptive operations. Acceptance is the [repeatable VM workflow](20-testing-strategy.md), not parity with a managed cloud database service.
