
---
name: nodejs-best-practices
description: Design and implement reliable Node.js CLI applications with TypeScript, async workflows, SSH orchestration, resource management, and maintainable architecture. Use when building or reviewing dbctl.
---

# Node.js Best Practices

## Project Context

`dbctl` is a local Node.js and TypeScript CLI for managing remote Ubuntu servers and MongoDB installations over SSH.

- No web dashboard or backend API.
- No permanently running remote agent.
- All server management and metrics collection should be CLI-based.

## Architecture

- Keep the CLI as the composition root: parse arguments, validate input, invoke application services, and format output.
- Separate command handlers, application logic, domain models, infrastructure adapters, persistence, and presentation.
- Keep business logic independent of Commander.js, SSH libraries, terminal rendering, and filesystem details.
- Define interfaces at infrastructure boundaries.
- Avoid circular dependencies and oversized service classes.
- Centralize configuration loading and dependency construction.

## Async Operations

- Use `async`/`await` consistently.
- Await every asynchronous operation. Never create floating Promises.
- Use `Promise.all` only for independent operations.
- Use bounded concurrency for multi-server operations.
- Use `Promise.allSettled` when every target must be reported, even if some operations fail.
- Add timeouts to network and remote operations.
- Support `AbortSignal` for cancellation where practical.
- Propagate cancellation instead of converting it into an ordinary failure.
- Use bounded retries with backoff only for transient, idempotent operations.
- Never automatically retry destructive operations without a safe strategy.

## Resource Management

Treat these as resources requiring cleanup:

- SSH connections and channels
- Streams
- File handles
- Child processes
- Timers
- Temporary files

Use `try/finally` or dedicated lifecycle helpers to guarantee cleanup.

Handle SIGINT and SIGTERM gracefully:

1. Stop scheduling new work.
2. Cancel active tasks where possible.
3. Close SSH connections and streams.
4. Clean up temporary resources.
5. Exit with an appropriate status code.

Do not leave child processes or SSH sessions running after a command finishes.

## CLI Design

- Commands must have predictable exit codes.
- Provide concise and actionable error messages.
- Support `--help` and consistent option naming.
- Avoid interactive prompts in non-interactive environments.
- Require explicit flags for unattended execution.
- Confirm destructive operations.
- Provide a deliberate `--yes` option for automation.
- Keep terminal rendering separate from command logic.
- When outputting JSON, write progress and diagnostics to stderr.

## Configuration and Persistence

- Validate configuration at runtime using a schema.
- Use atomic writes for local configuration updates where feasible.
- Set restrictive permissions on files containing secrets.
- Handle missing, corrupt, and incompatible configuration explicitly.
- Store only the minimum credentials and metadata required.

## Logging and Error Handling

- Use structured logging with appropriate levels.
- Never log passwords, private keys, tokens, or credentials.
- Define typed application errors.
- Preserve original error causes.
- Distinguish validation, authentication, connectivity, timeout, remote-command, and persistence errors.
- Include server and operation context without exposing secrets.

## Testing

- Unit-test domain and application logic without real SSH connections.
- Mock infrastructure through interfaces.
- Test timeouts, cancellation, partial failures, and cleanup.
- Add integration tests for SSH and filesystem adapters.
- Never depend on production servers or real credentials in automated tests.

## Implementation Workflow

1. Inspect the existing project structure.
2. Identify the command, use case, domain types, and infrastructure boundaries.
3. Define input/output types and expected failures.
4. Implement the smallest cohesive change.
5. Add tests for success and failure scenarios.
6. Run formatting, linting, type-checking, and tests.
7. Update CLI help and documentation when behavior changes.

## Definition of Done

- No unhandled Promise rejections.
- Resources are cleaned up correctly.
- Cancellation is handled.
- Errors are actionable.
- Secrets are redacted.
- Important failure paths are tested.
- CLI output and exit codes are consistent.
