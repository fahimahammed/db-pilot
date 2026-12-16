---
name: fastify-sqlite-api
description: Use when adding or changing a dbpilot API route, permission check, audit record, API token or session, or when a route needs to trigger work on a server or cluster.
---

# API routes in dbpilot

**Routes record intent. The worker does the work.** No route calls SSH, MongoDB, DNS or S3 to change something.

## Changing route, in this order

1. Authenticate: session or scoped token.
2. Check the role **on the server**: Owner, Operator or Viewer.
3. Validate params and body with Zod.
4. In **one** SQLite transaction: create the operation and its audit record.
5. Return `202` with `{ operationId }` and a `Location` header.

```ts
app.post('/clusters/:id/switchover', {
  config: { roles: ['owner', 'operator'] },            // required on every route
  schema: { params: ClusterParams, headers: IdempotencyHeaders },
}, async (req, reply) => {
  const op = startOperation(db, {                       // operation + audit, one transaction
    clusterId: req.params.id, type: 'switchover',
    requestedBy: req.user.id, idempotencyKey: req.headers['idempotency-key'],
  });
  return reply.code(202).header('location', `/operations/${op.id}`).send({ operationId: op.id });
});
```

| Case | Status |
|---|---|
| Not signed in / wrong role | 401 / 403, with the refusal audited |
| Not found, or in a project the user cannot see | 404 |
| Cluster already has an active operation | 409 with that operation's id |
| Same idempotency key again | 202 with the **same** operation |
| Bad input, or a changing route without an `Idempotency-Key` header | 400 |
| Dangerous action (delete, forced recovery) without the typed cluster name in the body | 422 |

Deleting a cluster is an operation like any other. It is Owner only, offers a final backup and keeps existing backups.

## Rules

- A route without `config.roles` must stop the app from starting.
- Secrets are returned once, on creation. Later reads return only `hasPassword: true`.
- Responses use a schema, so new database columns never leak.
- Audit: who, what, target, result, time. No request bodies.
- Pre-checks such as "is the cluster healthy?" help the user, but the worker checks again before acting.

## Tests for each route

Every role, including signed out. Wrong project. Duplicate request. Busy cluster. No secret in the response, log or audit record.
