# 05 · System architecture

[Full architecture](diagrams/full-architecture.md) · [Compact system view](diagrams/system-architecture.mmd) · [Module graph](diagrams/module-dependency-graph.mmd) · [Architecture review](26-architecture-review.md)

```text
src/cli/{commands,formatters,terminal}    # Argument parsing, prompts, streams
src/core/{server,mongodb,database,metrics,backup,diagnostics,operations}
src/core/{ports,contracts}               # Domain-defined capabilities and errors
src/adapters/{ssh,ubuntu,systemd,apt,mongo,backup,storage,credentials}
src/bootstrap/                          # Dependency wiring, signal ownership
remote/                                 # Versioned, reviewed admin-installed helper and units
tests/{unit,integration,e2e,fixtures}
```

Dependencies: CLI → use cases → core ports; adapters implement ports; bootstrap wires concrete implementations. Core knows target identity and operation semantics but not Commander, `ssh2`, shell, driver or SQLite types. Keep repositories, credential providers and result serialization at boundaries. Existing native services serve client traffic independently of the CLI. Normally the CLI opens one authenticated SSH transport per host per invocation, optionally opens a loopback tunnel for the driver, and tears both down. Scheduled backups run as one-shot jobs under systemd without the CLI.

```ts
type Invocation = { opId: string; targetId: string; signal: AbortSignal };
interface RemoteExecutor {
  run<K extends OperationName>(ctx: Invocation, name: K, input: OperationInput<K>): Promise<OperationResult<K>>;
}
interface OperationStore {
  create(intent: OperationIntent): Promise<void>;
  transition(id: string, from: OpState, to: OpState, evidence: SafeEvidence): Promise<void>;
}
```

`OperationName`, input and result types are inferred from a closed registry of validated schemas. Large archive/log data use streaming ports with separate typed control results, not `OperationResult` buffers. Core errors carry stable code, phase, retryability, safe hint, and operation ID when allocated. Infrastructure exceptions are normalized before output. Inject fake clock, sessions, process results and repositories in unit tests. Contract-test real adapters separately.

Future engines can share host inventory, operation orchestration, clocks, storage adapters and SSH. Add new capability ports when a second engine needs them; don't invent a universal backup/configuration interface or dynamic plugin loader now.
