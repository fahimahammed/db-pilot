# 08 · Server management

Inventory prevents repeated connection entry and wrong-host mistakes. `core/server` resolves aliases, calls a read-only SSH probe, normalizes host facts and commits the validated record after success. [Registration diagram](diagrams/server-registration-flow.mmd).

```yaml
schemaVersion: 1
servers:
  - id: 0f1c08c9-fa26-4bcf-b289-a9381f464064
    alias: production-01
    host: 192.168.1.100
    port: 22
    user: ubuntu
    sshAuth: { type: keyFile, path: ~/.ssh/id_ed25519 }
    hostKey: { algorithm: ssh-ed25519, fingerprint: 'SHA256:<verified-value>' }
    mongo:
      port: 27017
      tls: { mode: ssh-loopback }
      authDb: admin
      credentialRef: 'keychain:<deployment-id>:operator'
```

`mongo` is optional until installation succeeds. `sshAuth` discriminates `agent` and `keyFile`; no passphrase in inventory. Alias `[a-z][a-z0-9-]{0,62}` unique, immutable UUID identity, strict DNS/IP syntax (no URI, newline or flags), SSH port integer 1–65535 and POSIX login name validation. Refuse root for managed operations. Import OpenSSH profile fields at add time per [09](09-ssh-architecture.md), then persist resolved settings so config drift cannot silently retarget an existing alias. Reject duplicate normalized host/port records in the same inventory; do not infer sameness from DNS alone. Remote lock still serializes when different profiles address the same host.

Parse `/etc/os-release` as data, require `ID=ubuntu`, expected `VERSION_ID` and matching codename; never source it. Cross-check `dpkg --print-architecture` with `uname -m`; probe systemd, boot ID, CPU features, memory, mount stats and uptime. `server info` reports timestamp and capabilities. `health` uses available memory/disk+inodes, reboot-required signal and dependency status; default disk warning ≥85%, critical ≥95% on relevant mounts; override local thresholds via typed settings. A permissions error is not empty output. Separate observed host identity, SSH auth and MongoDB readiness in reports.

Registration doesn't install dependencies or edit remote configuration. `remove` marks inventory inactive without deleting history, data, remote jobs or backups. Show timer status if known, never imply its absence without evidence. Re-add a removed endpoint only after verifying trust again; provide explicit history linkage when remote deployment identity is the same. Test duplicate aliases, wrong keys, DNS drift, unsupported OS, missing facts and interrupted inventory writes.
