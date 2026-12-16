# dbpilot documentation

**Project status: Phase 1 is built, but not yet tried on a real server.** From the web console you can add a server and create a one-node MongoDB on it, with login, TLS, a closed firewall, users, allowed addresses, a Cloudflare name, basic metrics and dump import. Everything was tested against a simulated server only. Human tests 0.1 to 0.7 and 1.1 to 1.17 on a real VPS are still open, so use throwaway servers and fake data. There are no backups before Phase 2. Pages marked *target* describe how dbpilot must work once the named phase is finished.

| Read this | To learn | Usable today? |
|---|---|---|
| [Requirements](../dbpilot.md) | What dbpilot is, decisions, architecture, requirements | Yes |
| [1. Prerequisites](./01-prerequisites.md) | Servers, accounts, ports and tools you need | Yes |
| [2. Tech stack](./02-tech-stack.md) | What we use, versions and why | Yes |
| [3. Implementation plan](./03-implementation-plan.md) | All phases, work items and gates | Yes |
| [4. Setup guide](./04-setup-guide.md) | Prepare the control VPS, database servers and storage | Server part yes. Sections D and E work for one node. Three nodes and the packaged release are *target* |
| [5. Human testing guide](./05-human-testing-guide.md) | Test by hand, step by step, on 1, 2 or 3 VPS servers | Part A, B0 and B1 yes, the rest of Part B is *target* |
| [6. Production deployment](./06-production-deployment.md) | Go live safely | *Target*, Phase 4 |
| [7. Operations runbook](./07-operations-runbook.md) | What to do when something breaks | *Target*, Phase 4 |
| [8. Testing on AWS EC2](./08-aws-ec2-testing.md) | Create the test servers on AWS | Yes |
| [Phase 0A build plan](./plans/2026-12-16-phase-0a-foundation.md) | Task-by-task plan for the first code | Yes |
| [Phase 0B build plan](./plans/2026-12-16-phase-0b-api-and-access.md) | Decisions and routes of the API | Yes |
| [Phase 0C build plan](./plans/2026-12-16-phase-0c-web-console.md) | Decisions and tests of the web console | Yes |
| [Phase 1 build plan](./plans/2026-12-16-phase-1-single-node.md) | Decisions and tests of the single node | Yes |
| [MongoDB reference](./mongodb/README.md) | MongoDB's own replica set procedures | Yes |

**Suggested order:** Prerequisites → Human testing guide Part A → Phase 0A build plan.

When a document and [`dbpilot.md`](../dbpilot.md) disagree, `dbpilot.md` wins. Fix the other document.
