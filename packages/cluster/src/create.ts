import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictError } from '@dbpilot/core';
import { BackupStore, type ClusterRecord, ClusterStore, type NewNode } from '@dbpilot/store';
import { createAuthority, issueMemberCertificate, type KeyPair } from './certificates.ts';
import { namesOf } from './dns.ts';
import { nameOfNumber } from './members.ts';
import { majorOf, MONGODB_VERSIONS, newestVersion, olderThan } from './versions.ts';
import { type Accounts, secretContext } from './tools.ts';
import { type ClusterDeps, planOperation } from './worker.ts';

/** A server, with the addresses that the database uses on it. */
export interface Place {
  serverId: string;
  address: string;
  publicAddress: string;
}
export interface NewCluster extends Place {
  name: string;
  maxConnections: number;
  /** Two more servers make it highly available. */
  others?: Place[];
}

/** Characters that need no escaping in a connection string. */
export const newPassword = (): string => randomBytes(24).toString('base64url');

type Deps = Pick<ClusterDeps, 'db' | 'keys' | 'now'>;

function newNode({ keys, now }: Deps, ca: KeyPair & { clusterId: string }, place: Place, hostname: string | null): NewNode {
  const id = randomUUID();
  const ips = ['127.0.0.1', ...new Set([place.address, place.publicAddress])];
  const member = issueMemberCertificate(ca, { clusterId: ca.clusterId, ips, hostname }, now());
  return {
    id, clusterId: ca.clusterId, serverId: place.serverId, address: place.address, publicAddress: place.publicAddress,
    hostname, certificate: member.certificate, certificateExpiresAt: member.expiresAt,
    keySealed: keys.seal(member.privateKey, secretContext.nodeKey(id)),
  };
}

function saveCluster(deps: Deps, input: NewCluster, version: string, accounts: Accounts): string {
  const { db, keys, now } = deps;
  const id = randomUUID();
  const ca = createAuthority(id, now());
  const cluster: Omit<ClusterRecord, 'status' | 'createdAt' | 'zone'> = {
    id, name: input.name, version, maxConnections: input.maxConnections,
    caCertificate: ca.certificate,
    caKeySealed: keys.seal(ca.privateKey, secretContext.caKey(id)),
    accountsSealed: keys.seal(JSON.stringify(accounts), secretContext.accounts(id)),
  };
  new ClusterStore(db).create(cluster, [input, ...(input.others ?? [])].map((place) => newNode(deps, ca, place, null)));
  return id;
}

/** Saves the cluster with its keys, and the operation that builds it. Nothing happens on the server yet. */
export function planCluster(deps: Deps, input: NewCluster, requestedBy: string): { id: string; operationId: string } {
  const id = saveCluster(deps, input, newestVersion(), { admin: newPassword(), monitor: newPassword() });
  return { id, operationId: planOperation(deps, id, input.others?.length ? 'create-set' : 'create', requestedBy) };
}

/** More members make elections slower and need more servers, and dbpilot is made for three. */
export const MAX_MEMBERS = 3;

function addNodes(deps: Deps, clusterId: string, places: readonly Place[]): void {
  const clusters = new ClusterStore(deps.db);
  const { name, zone, caCertificate, caKeySealed } = clusters.get(clusterId);
  const ca = { clusterId, certificate: caCertificate, privateKey: deps.keys.unseal(caKeySealed, secretContext.caKey(clusterId)) };
  for (const place of places) {
    const hostname = zone === null ? null : namesOf(name, zone).member(clusters.nextNumber(clusterId));
    clusters.addMember(newNode(deps, ca, place, hostname));
  }
}

/** Half-finished members would be in the way of every other change of the members. */
function mustBeSettled(deps: Deps, clusterId: string, except?: string): void {
  const open = new ClusterStore(deps.db).members(clusterId).filter((n) => n.state === 'joining' && n.id !== except);
  if (open.length > 0) {
    throw new ConflictError(`${open.map((n) => nameOfNumber(n.number)).join(' and ')} did not finish joining. Continue that operation, or remove the server first`);
  }
}

export function planGrow(deps: Deps, clusterId: string, places: readonly Place[], requestedBy: string): string {
  return planOperation(deps, clusterId, 'grow', requestedBy, () => {
    mustBeSettled(deps, clusterId);
    if (new ClusterStore(deps.db).members(clusterId).length + places.length > MAX_MEMBERS) {
      throw new ConflictError(`A database has at most ${MAX_MEMBERS} servers. Replace one instead`);
    }
    addNodes(deps, clusterId, places);
    return {};
  });
}

/** Only a newer tested patch of the same major version. Starting is the same as for every other change. */
export function planUpdate(deps: Deps, clusterId: string, version: string, requestedBy: string): string {
  return planOperation(deps, clusterId, 'update', requestedBy, () => {
    const { version: current } = new ClusterStore(deps.db).get(clusterId);
    if (!MONGODB_VERSIONS.includes(version)) throw new ConflictError(`${version} is not on the tested list of this dbpilot`);
    if (version === current) throw new ConflictError(`The database already runs ${version}`);
    if (majorOf(version) !== majorOf(current)) throw new ConflictError(`${current} to ${version} is a major upgrade, which dbpilot does not do`);
    if (olderThan(version, current)) throw new ConflictError(`${version} is older than ${current}. dbpilot never goes back`);
    mustBeSettled(deps, clusterId);
    return { params: { version } };
  });
}

/** `gone`: the server will never answer again. Nothing is changed on it. */
export function planReplace(deps: Deps, clusterId: string, leaving: string, place: Place, gone: boolean, requestedBy: string): string {
  return planOperation(deps, clusterId, 'replace-member', requestedBy, () => {
    mustBeSettled(deps, clusterId);
    addNodes(deps, clusterId, [place]);
    return { params: { leaving, gone } };
  });
}

export function planRemove(deps: Deps, clusterId: string, leaving: string, gone: boolean, requestedBy: string): string {
  return planOperation(deps, clusterId, 'remove-member', requestedBy, () => {
    const clusters = new ClusterStore(deps.db);
    if (clusters.member(leaving).state === 'member') mustBeSettled(deps, clusterId);
    if (clusters.members(clusterId).length < 2) throw new ConflictError('This is the only server of the database. Delete the database instead');
    return { params: { leaving, gone } };
  });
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
