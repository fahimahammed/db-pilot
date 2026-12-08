# 20 · Packaging and distribution

Use pnpm for development and CI, and distribute one scoped package through the npm registry with `bin: { dbpilot: "dist/cli/index.js" }`, a Node shebang and ESM build. Pin pnpm in `package.json` and use that version locally and in CI. Commit `pnpm-lock.yaml` as the project's sole JavaScript lockfile. Scope below is a placeholder until namespace ownership is decided. No postinstall that edits `~/.dbpilot`, performs SSH or provisions hosts. `dbpilot init` writes local state only. Ship admin-provisioned, reviewed helper, operation scripts and timer templates as static versioned assets with checksums; document how an authorized admin verifies and provisions them separately.

```sh
pnpm add --global @your-scope/dbpilot@<version>
dbpilot --version
pnpm --package=@your-scope/dbpilot@<version> dlx dbpilot --help
```

The published CLI does not require pnpm at runtime. Users may also install it with `npm install --global` or run a pinned release with `npm exec --package=@your-scope/dbpilot@<version> -- dbpilot --help`.

Support macOS arm64/x64 and Linux x64/arm64 after CI matrix; Windows initially via WSL2 on Linux filesystem, WSL OpenSSH agent/key paths rather than Windows ACL assumptions. Native Windows needs dedicated signing, ACL, named-pipe agent and safe process tests. Local Docker may simplify CI but is not a runtime requirement. Publish supported platform, Node patch, SSH crypto/auth modes and optional credential/backend dependency table. Diagnose missing `age`, locked secret store and unavailable SSH agent precisely; normal read and help paths remain usable.

Pipeline: `pnpm install --frozen-lockfile`, compile/lint/typecheck, run unit/integration and qualified VM jobs, then `pnpm pack`. Install the tarball in clean pnpm and npm test prefixes; verify executable bit, package contents, production dependency tree and install-time behavior. Publish the tested artifact to the npm registry using trusted publishing/provenance when supported by the chosen release client. Use limited credentials, immutable artifacts, a tagged changelog and rollback instructions. Version CLI API, remote helper protocol, package compatibility policy, data schema and backup format explicitly. Reject helper ABI mismatches with actionable guidance. Test supported migration and rollback via previous binary plus a compatible persisted-state snapshot. Standalone executables deferred until measured demand justifies cross-platform signing, assets and update complexity.
