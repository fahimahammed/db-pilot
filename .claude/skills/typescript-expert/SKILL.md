---
name: typescript-expert
description: Use when writing, reviewing or refactoring TypeScript in dbpilot, creating a workspace package, or hitting ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX, module resolution or type-stripping errors.
---

# TypeScript in dbpilot

Node 26 runs `.ts` files directly. There is no build step, so only syntax that can be erased is allowed.

## Rules

| Topic | Do |
|---|---|
| Fixed values | `as const` array plus a union type. No `enum`, `namespace` or parameter properties |
| Imports | Relative imports end in `.ts`. Use `import type` for types |
| Packages | `@dbpilot/core`, `store`, `ssh`, `cli`, each with `"exports": "./src/index.ts"` |
| Outside data | Parse with Zod: API input, files, SQLite JSON and **server output**. Type it as `unknown` first |
| Missing values | `null` with a reason. Never `0` or `''` |
| Errors | Typed classes from `@dbpilot/core`, such as `ConnectionLostError`. Keep `cause` |
| Units | In the name: `timeoutMs`, `memoryMb`, `lagSeconds` |

## Boundaries

`packages/core` holds rules, plans and interfaces. It imports no SSH, HTTP, SQL or file code. Adapters implement its interfaces, and apps connect them.

Check before finishing. This must print nothing:

```bash
grep -rnE "from '(ssh2|better-sqlite3|fastify|mongodb|node:(fs|net|http|child_process))" packages/core/src --include='*.ts' --exclude='*.test.ts'
```

## Example

```ts
import type { OperationStore } from './ports.ts';

export const CLUSTER_STATUSES = ['creating', 'ready', 'degraded', 'failed'] as const;
export type ClusterStatus = (typeof CLUSTER_STATUSES)[number];

export class ClusterService {
  readonly #store: OperationStore;
  constructor(store: OperationStore) { this.#store = store; }
}
```

## Done when

`pnpm typecheck` and `pnpm test` pass, with no `any`, `@ts-ignore` or `!` added.
