import { randomBytes, randomUUID } from 'node:crypto';
import { type ClusterRecord, ClusterStore, type Database, type KeyRing, type NodeRecord } from '@dbpilot/store';
import { createAuthority, issueMemberCertificate } from './certificates.ts';
import { type Accounts, MONGODB_VERSIONS, secretContext } from './operations.ts';
import { planOperation } from './worker.ts';

export interface NewCluster {
  name: string;
  serverId: string;
  address: string;
  publicAddress: string;
  maxConnections: number;
}

/** Characters that need no escaping in a connection string. */
export const newPassword = (): string => randomBytes(24).toString('base64url');

/** Saves the cluster with its keys, and the operation that builds it. Nothing happens on the server yet. */
export function planCluster(
  { db, keys, now }: { db: Database; keys: KeyRing; now: () => number },
  input: NewCluster,
  requestedBy: string,
): { id: string; operationId: string } {
  const id = randomUUID();
  const nodeId = randomUUID();
  const ca = createAuthority(id, now());
  const ips = ['127.0.0.1', ...new Set([input.address, input.publicAddress])];
  const member = issueMemberCertificate(ca, { clusterId: id, ips, hostname: null }, now());
  const accounts: Accounts = { admin: newPassword(), monitor: newPassword() };
  const cluster: Omit<ClusterRecord, 'status' | 'createdAt' | 'zone'> = {
    id, name: input.name, version: MONGODB_VERSIONS[0], maxConnections: input.maxConnections,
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
  return { id, operationId: planOperation({ db, keys }, id, 'create', requestedBy) };
}
