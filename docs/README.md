# dbpilot documentation

**Project status: Phase 4 is built, but not yet tried on a real server.** From the web console you can create a MongoDB on one or three servers, grow it, switch the primary, replace a server, back it up to R2 or S3 and restore any second of the shown window. dbpilot now emails grouped alerts, calls an outside heartbeat, shows server logs and the log of every operation, and installs tested MongoDB patches one server at a time, by hand or in a weekly window. It installs from a signed release with one command and updates itself, going back when a new version does not start. Everything was tested against simulated servers, storage and a fake root folder only. Part A and human tests 0.1 to 4.8 are still open, so use throwaway servers and fake data, and **do not trust a backup before test 2.1 passed**.

| Read this | To learn | Usable today? |
|---|---|---|
| [Requirements](../dbpilot.md) | What dbpilot is, decisions, architecture, requirements | Yes |
| [1. Prerequisites](./01-prerequisites.md) | Servers, accounts, ports and tools you need | Yes |
| [2. Tech stack](./02-tech-stack.md) | What we use, versions and why | Yes |
| [3. Implementation plan](./03-implementation-plan.md) | All phases, work items and gates | Yes |
| [4. Setup guide](./04-setup-guide.md) | Prepare the control VPS, database servers and storage | Yes. The installer was not tried on a real VPS yet |
| [5. Human testing guide](./05-human-testing-guide.md) | Test by hand, step by step, on 1, 2 or 3 VPS servers | Yes, Part A and B0 to B4 |
| [6. Production deployment](./06-production-deployment.md) | Go live safely | Built. Not before tests 4.0 to 4.8 and the security review pass |
| [7. Operations runbook](./07-operations-runbook.md) | What to do when something breaks | Yes, R1 to R11 |
| [8. Testing on AWS EC2](./08-aws-ec2-testing.md) | Create the test servers on AWS | Yes |
| [9. Releasing through GitHub](./09-github-release.md) | Sign, publish and roll out a new dbpilot version | Written. Not tried on GitHub yet |
| [Phase 0A build plan](./plans/2026-12-16-phase-0a-foundation.md) | Task-by-task plan for the first code | Yes |
| [Phase 0B build plan](./plans/2026-12-16-phase-0b-api-and-access.md) | Decisions and routes of the API | Yes |
| [Phase 0C build plan](./plans/2026-12-16-phase-0c-web-console.md) | Decisions and tests of the web console | Yes |
| [Phase 1 build plan](./plans/2026-12-16-phase-1-single-node.md) | Decisions and tests of the single node | Yes |
| [Phase 2 build plan](./plans/2026-12-16-phase-2-backup-and-recovery.md) | Decisions and tests of backup and recovery | Yes |
| [Phase 3 build plan](./plans/2026-12-16-phase-3-high-availability.md) | Decisions and tests of high availability | Yes |
| [Phase 4 build plan](./plans/2026-12-17-phase-4-production-release.md) | Decisions and tests of the production release | Yes |
| [MongoDB reference](./mongodb/README.md) | MongoDB's own replica set procedures | Yes |

**Suggested order:** Prerequisites → Human testing guide Part A → Phase 0A build plan.

When a document and [`dbpilot.md`](../dbpilot.md) disagree, `dbpilot.md` wins. Fix the other document.
