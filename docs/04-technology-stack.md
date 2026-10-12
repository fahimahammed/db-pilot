# 04 · Technology stack

**Verified:** Node.js 26 was Active LTS on 2026-12-08; the upstream schedule lists Active LTS from 2026-10-28, maintenance from 2027-10-20 and EOL 2029-04-30. `node:sqlite` is documented, with release-candidate stability in the v26 API at review. Use only built-in APIs qualified against the chosen minimum patch.

| Choice | Decision and reason | Qualification or fallback |
|---|---|---|
| Node 26 + TypeScript | ESM/NodeNext, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `useUnknownInCatchVariables`, target ES2024; emit JS at build | npm engine `>=26 <27`; qualify supported Node 26 patches and automate updates |
| Commander.js | Preferred; subcommands and parse/usage hooks, centralized output and exit control | Run exit-code and help snapshots; import heavy services only upon dispatch |
| `ssh2` | Direct binary-safe channels, verification callback, SFTP and forwarding. OpenSSH subprocess alternative has mature config support but splits command, verification and transfer integration | Pin released package; test against real Ubuntu OpenSSH, on both local host OS families. No agent forwarding |
| MongoDB Node driver | Use BSON commands locally over SSH TCP forwarding; avoids injecting shell/JS and spawning `mongosh` per sample | Gate driver on documented wire compatibility and TLS/loopback tests for both lines |
| Zod + `yaml` | Strict schemas for inventory/settings/protocol; YAML readable by operators; JSON for external output, journaling and metadata | Reject duplicate/unknown keys and unsafe tags; cap size/nesting and disable YAML aliases |
| SQLite | `node:sqlite` behind repository port, synchronous short operations, no npm native addon | `better-sqlite3` alternative if built-in API fails qualification; require prebuilds or CI toolchain support before selection |
| Pino | Sanitized structured operational logs, active only when needed | File rotation/retention owned by app, no raw debug payloads; test nested redaction |
| Vitest | Unit and integration suites; separate VM jobs for systemd/APT | No dependency/runtime installation in this design task |
| Terminal libraries | `@inquirer/prompts` for masked prompts; Chalk for semantic colors; cli-table3 for static tables; lazy-load optional ora for long TTY workflows | Use pure frame renderer for watch; defer Ink (React runtime, useful for multi-pane TUI); skip boxen (decoration only) |
| pnpm | Project package manager for dependencies, scripts, CI and tarball builds. Distribute the scoped CLI package via the npm registry. | Pin an exact pnpm version using `packageManager` in `package.json`; commit `pnpm-lock.yaml` and use `pnpm install --frozen-lockfile` in CI. |

CI must test Node engine compatibility, license policy, the pnpm lockfile, sensitive-output tests, cold start, and host capability gates. Do not pin dependency majors in the spec without release metadata and smoke evidence. See [sources](25-source-register.md).
