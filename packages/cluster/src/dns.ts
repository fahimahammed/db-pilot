import { ConnectionLostError } from '@dbpilot/core';

const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 20_000;
const TTL_SECONDS = 60;

export interface WantedRecord {
  type: 'A' | 'SRV' | 'TXT';
  name: string;
  content?: string;
  data?: { priority: number; weight: number; port: number; target: string };
}
interface FoundRecord extends WantedRecord {
  id: string;
  comment?: string | null;
  proxied?: boolean;
  ttl?: number;
}

export const namesOf = (cluster: string, zone: string) => {
  const base = `${cluster}.db.${zone}`;
  return { base, member: (number: number) => `n${number}.${base}`, primary: `primary.${base}`, srv: `_mongodb._tcp.${base}` };
};

export interface NamedMember {
  number: number;
  publicAddress: string;
  /** Applications start with the listed ones. MongoDB tells them about all others. */
  isListed: boolean;
}

export function recordsFor(cluster: string, zone: string, members: readonly NamedMember[], primaryAddress: string): WantedRecord[] {
  const { base, member, primary, srv } = namesOf(cluster, zone);
  return [
    ...members.map((m): WantedRecord => ({ type: 'A', name: member(m.number), content: m.publicAddress })),
    { type: 'A', name: primary, content: primaryAddress },
    ...members.filter((m) => m.isListed).map((m): WantedRecord =>
      ({ type: 'SRV', name: srv, data: { priority: 0, weight: 0, port: 27017, target: member(m.number) } })),
    { type: 'TXT', name: base, content: `"replicaSet=${cluster}&authSource=admin"` },
  ];
}

const unquoted = (text: string | undefined): string => (text ?? '').replace(/^"|"$/g, '');
const isSame = (found: FoundRecord, wanted: WantedRecord): boolean =>
  found.type === wanted.type && found.proxied !== true && found.ttl === TTL_SECONDS &&
  (wanted.data
    ? found.data?.target === wanted.data.target && found.data.port === wanted.data.port &&
      found.data.priority === wanted.data.priority && found.data.weight === wanted.data.weight
    : unquoted(found.content) === unquoted(wanted.content));

/** Cloudflare refuses `proxied` for records that can never be proxied. */
const recordBody = (w: WantedRecord, mark: string) =>
  ({ ...w, ttl: TTL_SECONDS, comment: mark, ...(w.type === 'A' && { proxied: false }) });

/** Cloudflare DNS. It changes only records that carry the mark of the cluster. */
export class Cloudflare {
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(token: string, fetcher: typeof fetch) {
    this.#token = token;
    this.#fetch = fetcher;
  }

  async findZone(name: string): Promise<string> {
    const zones = (await this.#call('GET', `/zones?name=${encodeURIComponent(name)}`)).result as { id: string; name: string }[];
    const zone = zones.find((z) => z.name === name);
    if (!zone || !/^[0-9a-f]{32}$/.test(zone.id)) {
      throw new Error(`This token cannot see the zone ${name}. It needs the permissions Zone Read and DNS Edit for it`);
    }
    return zone.id;
  }

  /** Whether the marked records are exactly the wanted ones. */
  async isPublished(zoneId: string, wanted: readonly WantedRecord[], mark: string): Promise<boolean> {
    const own = (await this.#records(zoneId)).filter((f) => f.comment === mark);
    return own.length === wanted.length && wanted.every((w) => own.some((f) => f.name === w.name && isSame(f, w)));
  }

  /** Makes the marked records exactly the wanted ones. New ones are there before old ones go. */
  async publish(zoneId: string, wanted: readonly WantedRecord[], mark: string): Promise<void> {
    const found = await this.#records(zoneId);
    for (const w of wanted) {
      const foreign = found.find((f) => f.name === w.name && f.comment !== mark);
      if (foreign) {
        throw new Error(`${w.name} already has a ${foreign.type} record that this database did not create. Remove it or use another name`);
      }
    }
    const old = found.filter((f) => f.comment === mark);
    const take = (fits: (f: FoundRecord) => boolean) => {
      const at = old.findIndex(fits);
      return at < 0 ? undefined : old.splice(at, 1)[0];
    };
    const missing = wanted.filter((w) => !take((f) => f.name === w.name && isSame(f, w)));
    for (const w of missing) {
      const own = take((f) => f.name === w.name && f.type === w.type);
      if (own) await this.#call('PUT', `/zones/${zoneId}/dns_records/${own.id}`, recordBody(w, mark));
      else await this.#call('POST', `/zones/${zoneId}/dns_records`, recordBody(w, mark));
    }
    for (const o of old) await this.#call('DELETE', `/zones/${zoneId}/dns_records/${o.id}`);
  }

  /** Only changes a record that this database already has. */
  async pointTo(zoneId: string, name: string, address: string, mark: string): Promise<void> {
    const own = (await this.#records(zoneId)).find((f) => f.name === name && f.type === 'A' && f.comment === mark);
    const wanted: WantedRecord = { type: 'A', name, content: address };
    if (own && !isSame(own, wanted)) await this.#call('PUT', `/zones/${zoneId}/dns_records/${own.id}`, recordBody(wanted, mark));
  }

  async ownRecords(zoneId: string, mark: string): Promise<string[]> {
    return (await this.#records(zoneId)).filter((r) => r.comment === mark).map((r) => r.id);
  }

  async removeOwn(zoneId: string, mark: string): Promise<void> {
    for (const id of await this.ownRecords(zoneId, mark)) {
      await this.#call('DELETE', `/zones/${zoneId}/dns_records/${id}`);
    }
  }

  async #records(zoneId: string): Promise<FoundRecord[]> {
    const all: FoundRecord[] = [];
    for (let page = 1; page <= 100; page++) {
      const answer = await this.#call('GET', `/zones/${zoneId}/dns_records?per_page=100&page=${page}`);
      all.push(...(answer.result as FoundRecord[]));
      if (page >= (answer.result_info?.total_pages ?? 1)) return all;
    }
    throw new Error('This zone has more than 10,000 records');
  }

  async #call(method: string, path: string, body?: object) {
    let response: Response;
    try {
      response = await this.#fetch(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#token}`, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (cause) {
      throw new ConnectionLostError('Cloudflare did not answer', { cause });
    }
    if (response.status >= 500 || response.status === 429) {
      throw new ConnectionLostError(`Cloudflare is not available now (status ${response.status})`);
    }
    const answer = (await response.json().catch(() => undefined)) as
      | { success?: boolean; result?: unknown; errors?: { code?: number; message?: string }[]; result_info?: { total_pages?: number } }
      | undefined;
    if (!response.ok || answer?.success !== true) {
      const why = answer?.errors?.map((e) => e.message).join('. ') || `status ${response.status}`;
      throw new Error(`Cloudflare refused: ${why.slice(0, 300)}`);
    }
    return answer;
  }
}
