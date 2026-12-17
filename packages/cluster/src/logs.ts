import { randomUUID } from 'node:crypto';
import { redact } from '@dbpilot/core';
import { BackupStore, ClusterStore, ServerStore } from '@dbpilot/store';
import { DatabaseNode } from './node.ts';
import { type Accounts, secretContext } from './tools.ts';
import type { ClusterDeps } from './worker.ts';

export interface LogQuery {
  service: 'mongod' | 'pbm-agent';
  minutes: number;
  contains: string;
  lines: number;
}
export interface LogLines {
  lines: string[];
  truncated: boolean;
}

/** FR-41: read on demand, through the helper. Nothing is copied to the controller. */
export async function readLogs(deps: ClusterDeps, nodeId: string, query: LogQuery): Promise<LogLines> {
  const clusters = new ClusterStore(deps.db);
  const record = clusters.member(nodeId);
  const cluster = clusters.get(record.clusterId);
  const node = new DatabaseNode(new ServerStore(deps.db).get(record.serverId), deps);
  try {
    const answer = await node.helper(`logs-${randomUUID()}`, 'logs.read', query, { timeoutMs: 90_000 }) as Partial<LogLines> | null;
    const lines = Array.isArray(answer?.lines) ? answer.lines.filter((l): l is string => typeof l === 'string') : [];
    // MongoDB and PBM hide passwords themselves. This is one more guard, for the secrets that dbpilot knows.
    const accounts = JSON.parse(deps.keys.unseal(cluster.accountsSealed, secretContext.accounts(cluster.id))) as Accounts;
    const storage = new BackupStore(deps.db).settings(cluster.id);
    const storageSecrets = storage ? Object.values(JSON.parse(deps.keys.unseal(storage.secretsSealed, secretContext.storage(cluster.id))) as Record<string, unknown>) : [];
    const secrets = [...Object.values(accounts), ...storageSecrets].filter((s): s is string => typeof s === 'string' && s.length >= 8);
    return { lines: lines.map((l) => redact(l, secrets)), truncated: answer?.truncated === true };
  } finally {
    node.close();
  }
}
