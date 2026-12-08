# 23 · Open questions and assumptions

### Decisions awaiting evidence

| Question | Default now | Needed before enabling |
|---|---|---|
| When will Resolute 8.0 server packages be present? | Disable APT install on this row | All required same-version packages from signed suite plus VM evidence for both architectures |
| Exact patch and tool release allowlists? | Explicit qualification required; no permissive wildcard defaults | Confirm published package signing fingerprints, effective security floors, dependencies, FCV and DB Tools compatibility in real VMs |
| Safe pre-start parsing of Mongo config? | Static+host checks and controlled restart/rollback | Patch-specific vendor support and a test proving any optional engine-level check does not open live data |
| Headless and persistent credentials? | Operator-owned vault references or tested OS-backed stores; reject unavailable secret flow | Audit access on Keychain/Secret Service and systemd encrypted credential creation/rotation on both Ubuntu releases |
| Local/remote encryption and read-only compatibility? | Required tools qualified for chosen capability; no automatic dependency install | Confirm age packaging, integrity failure behavior, absolute paths and approved admin provisioning process |
| TLS via the SSH tunnel? | Loopback SSH by default; require SAN and CA verification when TLS enabled | Real TLS hostname/tunnel tests with candidate profile and Database Tools |
| Who owns release name/license and update policy? | `dbpilot` binary, scope placeholder, Node 26 LTS | Namespace/conflict check, repository license decision and signed publishing workflow |

### Assumptions and future opportunities

The operator already controls the target and has administrative access for approved helper installation; a production-safe first install needs a sufficiently trusted host and maintenance window. Hosts are native systemd Ubuntu systems with valid clocks and network access to approved repositories. `dbpilot` does not control other operators/app writers, so restore isolation and backup quiescence are explicit operational commitments. One server alias targets one standalone MongoDB service. Time-series history, S3 integration, replica sets, cloud provisioning and additional engines can be separate projects backed by concrete operator need. Record actual workloads and RPO/RTO before recommending standby or snapshot strategies; none are promised by this MVP.
