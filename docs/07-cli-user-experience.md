# 07 · CLI user experience

Prefer terse nouns/verbs; help shows prerequisites, required options, examples, default scope, and whether an operation changes production. Error example: `PACKAGE_UNAVAILABLE: Ubuntu 26.04 (arm64) has no eligible MongoDB 8.0 server package. Run dbpilot mongodb compatibility production-01 --version 8.0.` No stacks or raw stdout by default.

| Mode | Behavior |
|---|---|
| Text | Align tables to terminal width; labels always accompany color, ISO timestamps and explicit units. Progress on stderr only. |
| JSON | One UTF-8 object plus newline for finite commands, even on failure; NDJSON `sample`, `log`, and `end` records for streams. `--output json` implies noninteractive and no color. |
| Quiet | Suppress progress and advisory stderr; retain result and fatal errors. |
| Verbose/debug | Show timing/context and phases; debug has sanitized adapter facts, never raw transcripts or credentials. `--quiet` conflicts with both. |
| Non-TTY/`--no-interaction` | No prompts/spinners/control sequences. Required flags, secret input or confirmation must be supplied ahead of time. |

Success schema: `{schemaVersion:1,ok:true,command,operationId,data,warnings:[]}`. Failure adds `error:{code,message,hint,phase,retryable}`; `data` may contain bounded safe partial observations. `operationId` null for unjournaled commands. Units and reason codes stable; breaking schema changes require a new schema version/major. NDJSON records carry `schemaVersion`, `type`, `sequence` and payload; terminal record carries final status or error. Handle stdout `EPIPE` by cleaning up channels and preserving real operation state; do not claim a mutation rolled back.

| Exit | Meaning |
|---:|---|
| 0 | Successful result, including completed status reports with nonfatal warnings |
| 1 | Unexpected or definite remote/local operation failure |
| 2 | Usage, config shape, missing required input or confirmation |
| 3 | Target/resource missing |
| 4 | Unsupported platform/version, unavailable approved package or missing prerequisite |
| 5 | SSH transport, identity or authentication failure before effect |
| 6 | Permission denied, drift, lock or state conflict before effect |
| 7 | Partial effect or inconclusive remote outcome; reconcile via ID |
| 8 | Health/doctor/diagnostics completed with a critical failed check |
| 130 | Ctrl+C, where no mutation result is uncertain |
| 143 | SIGTERM, where no mutation result is uncertain |

`status` can report inactive service as data and exit 0; health probes use exit 8 for a critical result. Uncertain effects take precedence over signal exits. For irreversible/disruptive requests, show exact target, operation, visible impact and relevant backup status before confirmation. Use `--confirm` with the specific typed subject to automate; no generic `--force`. Renderer strips terminal control characters from untrusted labels/logs. Test piped output, narrow widths, keyboard interrupt, invalid prompts and interleaved stderr.
