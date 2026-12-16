import { randomBytes, randomUUID } from 'node:crypto';
import { BackupStore, type ClusterRecord, ClusterStore, type NodeRecord } from '@dbpilot/store';
import { createAuthority, issueMemberCertificate } from './certificates.ts';
import { MONGODB_VERSIONS } from './operations.ts';
import { type Accounts, secretContext } from './tools.ts';
import { type ClusterDeps, planOperation } from './worker.ts';

export interface NewCluster {
  name: string;
  serverId: string;
  address: string;
  publicAddress: string;
  maxConnections: number;
}

/** Characters that need no escaping in a connection string. */
export const newPassword = (): string => randomBytes(24).toString('base64url');

type Deps = Pick<ClusterDeps, 'db' | 'keys' | 'now'>;

function saveCluster({ db, keys, now }: Deps, input: NewCluster, version: string, accounts: Accounts): string {
  const id = randomUUID();
  const nodeId = randomUUID();
  const ca = createAuthority(id, now());
  const ips = ['127.0.0.1', ...new Set([input.address, input.publicAddress])];
  const member = issueMemberCertificate(ca, { clusterId: id, ips, hostname: null }, now());
  const cluster: Omit<ClusterRecord, 'status' | 'createdAt' | 'zone'> = {
    id, name: input.name, version, maxConnections: input.maxConnections,
    caCertificate: ca.certificate,
    caKeySealed: keys.seal(ca.privateKey, secretContext.caKey(id)),
    accountsSealed: keys.seal(JSON.stringify(accounts), secretContext.accounts(id)),
  };
  const node: NodeRecord = {
    id: nodeId, clusterId: id, serverId: input.serverId, address: input.address, publicAddress: input.publicAddress,
    hostname: null, certificate: member.certificate, certificateExpiresAt: member.expiresAt,
    keySealed: keys.seal(member.privateKey, secretContext.nodeKey(nodeId)),
  };
  new ClusterStore(db).create(cluster, node);
  return id;
}

/** Saves the cluster with its keys, and the operation that builds it. Nothing happens on the server yet. */
export function planCluster(deps: Deps, input: NewCluster, requestedBy: string): { id: string; operationId: string } {
  const id = saveCluster(deps, input, MONGODB_VERSIONS[0], { admin: newPassword(), monitor: newPassword() });
  return { id, operationId: planOperation(deps, id, 'create', requestedBy) };
}

export interface NewRestore extends NewCluster {
  sourceId: string;
  isDrill: boolean;
  /** Seconds in UTC, such as 2026-12-16T02:00:00. Without it, `backup` is the name of a backup. */
  time?: string;
  backup?: string;
}

/** A restore always makes a new database (D8). The source can be deleted or broken. */
export function planRestore(deps: Deps, input: NewRestore, requestedBy: string): { id: string; operationId: string } {
  const { sourceId, isDrill, time = '', backup = '' } = input;
  const { version } = new ClusterStore(deps.db).get(sourceId);
  return deps.db.transaction(() => {
    const id = saveCluster(deps, input, version, { admin: newPassword(), monitor: newPassword(), backup: newPassword() });
    const operationId = planOperation(deps, id, 'restore', requestedBy, () => ({ params: { sourceId, time, backup } }));
    new BackupStore(deps.db).startRestore({
      id: operationId, sourceId, targetId: id, wanted: time || backup, isDrill, startedAt: deps.now(),
    });
    return { id, operationId };
  })();
}
