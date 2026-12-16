import { setTimeout as sleep } from 'node:timers/promises';
import { ConnectionLostError } from '@dbpilot/core';
import { type S3Bucket, StorageError } from './s3.ts';
import { lockSeconds } from './window.ts';

const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 20_000;
/** Rules with other ids belong to the owner of the bucket and stay as they are. */
const OWN = 'dbpilot-';
const PROOF_TRIES = 7;
const PROOF_WAIT_MS = 10_000;

export interface LockRule {
  id: string;
  enabled: boolean;
  prefix: string;
  condition: { type: 'Age'; maxAgeSeconds: number } | { type: 'Indefinite' };
}

/** Locks base backups and oplog. PBM writes its other files again and again, so those stay free. */
export function lockRules(prefix: string, retentionDays: number, keep: readonly string[]): LockRule[] {
  const age = { type: 'Age', maxAgeSeconds: lockSeconds(retentionDays) } as const;
  return [
    // The names of backups start with a year.
    { id: `${OWN}backups`, enabled: true, prefix: `${prefix}/2`, condition: age },
    { id: `${OWN}oplog`, enabled: true, prefix: `${prefix}/pbmPitr/`, condition: age },
    ...keep.map((name): LockRule => ({
      id: `${OWN}keep-${name.replaceAll(/\W/g, '')}`, enabled: true, prefix: `${prefix}/${name}`, condition: { type: 'Indefinite' },
    })),
  ];
}

/** The account in the address of an R2 bucket, or undefined for another storage. */
export function r2Account(endpoint: string): { account: string; jurisdiction: string | null } | undefined {
  const found = /^https:\/\/([0-9a-f]{32})(?:\.([a-z]{2,10}))?\.r2\.cloudflarestorage\.com$/.exec(endpoint);
  return found?.[1] ? { account: found[1], jurisdiction: found[2] ?? null } : undefined;
}

/** The bucket locks of R2. Its token can change them, so only the controller has it. */
export class R2Locks {
  readonly #path: string;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;

  constructor({ endpoint, bucket, token }: { endpoint: string; bucket: string; token: string }, fetcher: typeof fetch) {
    const found = r2Account(endpoint);
    if (!found) throw new Error('This is not the address of Cloudflare R2');
    this.#path = `/accounts/${found.account}/r2/buckets/${encodeURIComponent(bucket)}/lock`;
    this.#headers = {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      ...(found.jurisdiction && { 'cf-r2-jurisdiction': found.jurisdiction }),
    };
    this.#fetch = fetcher;
  }

  async apply(wanted: readonly LockRule[]): Promise<void> {
    const others = (await this.#rules()).filter((r) => !r.id.startsWith(OWN));
    await this.#call('PUT', { rules: [...others, ...wanted] });
    if (!(await this.isApplied(wanted))) throw new Error('Cloudflare accepted the lock rules, but does not show them');
  }

  async isApplied(wanted: readonly LockRule[]): Promise<boolean> {
    const text = (rules: readonly LockRule[]) => rules
      .map((r) => JSON.stringify([r.id, r.enabled, r.prefix, r.condition.type, r.condition.type === 'Age' ? r.condition.maxAgeSeconds : 0]))
      .sort().join();
    return text((await this.#rules()).filter((r) => r.id.startsWith(OWN))) === text(wanted);
  }

  async #rules(): Promise<LockRule[]> {
    const { rules } = (await this.#call('GET')) as { rules?: LockRule[] };
    return rules ?? [];
  }

  async #call(method: 'GET' | 'PUT', body?: object): Promise<object> {
    let response: Response;
    try {
      response = await this.#fetch(`${API}${this.#path}`, {
        method, headers: this.#headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new ConnectionLostError('Cloudflare does not answer', { cause });
    }
    if (response.status >= 500) throw new ConnectionLostError(`Cloudflare has a problem (${response.status})`);
    const answer = (await response.json().catch(() => undefined)) as
      { success?: boolean; result?: object; errors?: { message?: string }[] } | undefined;
    if (!answer?.success) {
      const why = answer?.errors?.[0]?.message ?? `status ${response.status}`;
      throw new Error(`Cloudflare refused the bucket lock: ${why}. The token needs the permission Workers R2 Storage: Edit`);
    }
    return answer.result ?? {};
  }
}

/** Tries to delete a locked file with the key that the database server has. That must fail. */
export async function proveLock(bucket: S3Bucket, lockedPrefix: string, wait: (ms: number) => Promise<unknown> = sleep): Promise<void> {
  const key = `${lockedPrefix}-dbpilot-lock-test`;
  const refused = async (): Promise<boolean> => {
    try {
      await bucket.delete(key);
      return false;
    } catch (error) {
      if (error instanceof StorageError) return true;
      throw error;
    }
  };
  // From an earlier test. When its lock has ended, it is deleted and written again.
  if (await refused()) return;
  for (let tries = 1; ; tries++) {
    await bucket.put(key, 'This file tests that nobody can delete it.');
    if (await refused()) return;
    if (tries === PROOF_TRIES) throw new Error('The bucket lock is set, but the storage still deletes locked files');
    await wait(PROOF_WAIT_MS);
  }
}
