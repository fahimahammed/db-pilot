import { OPERATION_STATUSES, STEP_STATUSES } from '@dbpilot/core';
import { ClusterStore, SqliteOperationStore } from '@dbpilot/store';
import { z } from 'zod';
import { ANY_ROLE } from '../access.ts';
import type { App, RouteDeps } from '../app.ts';

const LIST_LIMIT = 50;
/** The console asks every second. Logging each of those requests would hide everything else. */
export const POLLED = 'warn';

const OperationView = z.object({
  id: z.string(), clusterId: z.string(), clusterName: z.string().nullable(), type: z.string(), status: z.enum(OPERATION_STATUSES),
  requestedBy: z.string(), error: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
  steps: z.array(z.object({ key: z.string(), status: z.enum(STEP_STATUSES) })),
});

/** Reading only. Operations are started by the routes of the thing that they change. */
export function operationRoutes(app: App, deps: RouteDeps): void {
  const store = new SqliteOperationStore(deps.db);
  const clusters = new ClusterStore(deps.db);
  const named = <T extends { clusterId: string }>(o: T) => ({ ...o, clusterName: clusters.nameOf(o.clusterId) });

  app.get(
    '/api/operations',
    {
      config: { access: ANY_ROLE },
      logLevel: POLLED,
      schema: { response: { 200: z.object({ operations: z.array(OperationView) }) } },
    },
    async () => ({ operations: store.list(LIST_LIMIT).map(named) }),
  );

  app.get(
    '/api/operations/:id',
    {
      config: { access: ANY_ROLE },
      logLevel: POLLED,
      schema: { params: z.object({ id: z.string().max(100) }), response: { 200: OperationView } },
    },
    async (req) => named(store.view(req.params.id)),
  );
}
