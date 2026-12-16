---
name: tls-dns-networking
description: Use when working on dbpilot firewall rules, allowed client IPs or domains, certificates, private CA, Cloudflare DNS, mongodb+srv addresses, WireGuard or bindIp, or when clients cannot connect, get TLS errors or a server becomes unreachable.
---

# TLS, DNS and firewall

## Safe order

Firewall and login first, then TLS, then `bindIp`, then DNS. MongoDB must never listen on a network address before the first two are active.

## Firewall (nftables)

Default deny. Port 22 from the controller. Port 27017 from members, the controller and allowed clients only.

Every change must undo itself:

1. Save the current rules, starting with `flush ruleset`, so that restoring replaces instead of adds.
2. Check the new file with `nft -c -f`.
3. Start a **60-second** rollback timer on the server, then apply.
4. Open a **new** SSH connection. The existing one proves nothing, because established connections are still allowed.
5. Confirm through the new connection, which cancels the timer, and only then save the rules for boot.

Clients given as a domain: resolve on a schedule and keep the last good result if DNS fails. Refuse `0.0.0.0/0` without typed confirmation.

## DNS (Cloudflare)

| Record | Purpose |
|---|---|
| `A` per member, stable name | Used in the replica set config and certificates |
| `SRV _mongodb._tcp.<cluster>.db.<zone>` | One per member. This is the address applications use |
| `TXT <cluster>.db.<zone>` | `replicaSet=<name>&authSource=admin` |
| `A` primary | Only for tools that cannot use a replica set address |

- `proxied: false` on all of them. Cloudflare's proxy carries HTTP only.
- SRV targets must be under the same parent domain as the SRV name, or drivers refuse them.
- Drivers find a new primary through the member list, so failover needs **no** DNS change. Only the primary record moves (60 s TTL).
- If two members claim to be primary, change nothing.
- The token may edit DNS in one zone only. Touch only records that dbpilot created.

## Certificates

- One private CA per cluster. Its key stays encrypted on the controller and never reaches a database server.
- Member certificates list every name and IP in SAN, and include **both** `serverAuth` and `clientAuth`.
- Clients always verify the CA. Never put `tlsAllowInvalidCertificates` in a connection string or example.
- Renew 30 days early, one member at a time, and check what the server **really** presents afterwards.

## Cannot connect?

Check in order: DNS answer → provider firewall → nftables → `bindIp` → certificate name and expiry → login → role. On AWS, the security group is a second firewall.
