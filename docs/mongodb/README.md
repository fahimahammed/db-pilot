# MongoDB reference procedures

Copies of MongoDB's own manual pages, kept here as the reference for how replica sets work. dbpilot will automate these steps. They are not dbpilot instructions.

| Page | Use it for | dbpilot requirement |
|---|---|---|
| [Deploy a replica set](./deploy-replicaset.md) | Production three-member set | FR-10 |
| [Deploy for testing and development](./deploy-replicaset-for-testing-dev.md) | Learning only | None |
| [Deploy across regions](./deploy-geographically-distributed-replica-set.md) | Multi-region clusters | Phase 6 |
| [Expand a replica set](./expand-replicaset.md) | Adding members | FR-14, FR-15 |
| [Replace a member](./replace-replica-set-member.md) | Swapping a failed server | FR-16 |
| [Remove a member](./remove-replica-set-member.md) | Shrinking a set | FR-16 |
| [Add an arbiter](./add-replica-set-arbiter.md) | Background only. dbpilot uses three data-bearing members instead | None |
