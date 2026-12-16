# dbpilot documentation

**Project status: planning.** No product code exists yet. Pages marked *target* describe how dbpilot must work once the named phase is finished.

| Read this | To learn | Usable today? |
|---|---|---|
| [Requirements](../dbpilot.md) | What dbpilot is, decisions, architecture, requirements | Yes |
| [1. Prerequisites](./01-prerequisites.md) | Servers, accounts, ports and tools you need | Yes |
| [2. Tech stack](./02-tech-stack.md) | What we use, versions and why | Yes |
| [3. Implementation plan](./03-implementation-plan.md) | All phases, work items and gates | Yes |
| [4. Setup guide](./04-setup-guide.md) | Prepare the control VPS, database servers and storage | Server part yes, dbpilot part is *target* |
| [5. Human testing guide](./05-human-testing-guide.md) | Test by hand, step by step, on 1, 2 or 3 VPS servers | Part A yes, Part B is *target* |
| [6. Production deployment](./06-production-deployment.md) | Go live safely | *Target*, Phase 4 |
| [7. Operations runbook](./07-operations-runbook.md) | What to do when something breaks | *Target*, Phase 4 |
| [8. Testing on AWS EC2](./08-aws-ec2-testing.md) | Create the test servers on AWS | Yes |
| [Phase 0A build plan](./plans/2026-12-16-phase-0a-foundation.md) | Task-by-task plan for the first code | Yes |
| [MongoDB reference](./mongodb/README.md) | MongoDB's own replica set procedures | Yes |

**Suggested order:** Prerequisites → Human testing guide Part A → Phase 0A build plan.

When a document and [`dbpilot.md`](../dbpilot.md) disagree, `dbpilot.md` wins. Fix the other document.
