import { createHash, createHmac, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { ConnectionLostError } from '@dbpilot/core';

const TIMEOUT_MS = 60_000;

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}
export interface S3Target extends S3Credentials {
  endpoint: string;
  region: string;
  bucket: string;
}
export interface S3Object {
  key: string;
  size: number;
}

/** The storage refused a request. The code comes from the storage, for example AccessDenied. */
export class StorageError extends Error {
  override name = 'StorageError';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Addresses that are the controller itself, or that answer with cloud credentials. */
export const isOwnAddress = (ip: string): boolean =>
  /^(0|127)\.|^169\.254\./.test(ip) || /^\[?(::1?|fe[89ab].*|::ffff:.*)\]?$/i.test(ip);

/** Returns the endpoint in its normal form, or says what is wrong with it. */
export function checkEndpoint(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url?.protocol !== 'https:') throw new Error('The storage address must start with https://');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Enter only the address of the storage, without a bucket or path');
  }
  const { hostname } = url;
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || isOwnAddress(hostname)) {
    throw new Error('The storage cannot be on the control server itself');
  }
  // URL writes every odd form of an IPv4 address as four numbers. Such input is a trick or a mistake.
  if (isIP(hostname) && !text.includes(hostname)) throw new Error('Write the IP address as four numbers');
  return url.origin;
}

const hash = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();
/** Amazon's rule: everything except letters, numbers and -_.~ is escaped. */
const escape = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const escapePath = (key: string): string => key.split('/').map(escape).join('/');

/** AWS Signature Version 4, with the signature in a header. */
export function signedHeaders(r: S3Credentials & {
  method: string; url: URL; headers: Record<string, string>; body: Uint8Array; region: string; now: number;
}): Record<string, string> {
  const stamp = `${new Date(r.now).toISOString().replace(/[-:]|\.\d+/g, '')}`;
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = {
    ...r.headers, host: r.url.host, 'x-amz-content-sha256': hash(r.body), 'x-amz-date': stamp,
  };
  const names = Object.keys(headers).sort();
  const query = [...r.url.searchParams].map(([k, v]) => `${escape(k)}=${escape(v)}`).sort().join('&');
  const canonical = [
    r.method, r.url.pathname, query, ...names.map((n) => `${n}:${headers[n]?.trim()}`), '', names.join(';'),
    headers['x-amz-content-sha256'],
  ].join('\n');
  const scope = `${day}/${r.region}/s3/aws4_request`;
  const key = [day, r.region, 's3', 'aws4_request'].reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${r.secretAccessKey}`);
  const signature = hmac(key as Buffer, ['AWS4-HMAC-SHA256', stamp, scope, hash(canonical)].join('\n')).toString('hex');
  const { host: _, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${r.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

/** One bucket on Cloudflare R2, Amazon S3 or another storage with the same API. */
export class S3Bucket {
  readonly #target: S3Target;
  readonly #fetch: typeof fetch;

  constructor(target: S3Target, fetcher: typeof fetch) {
    this.#target = target;
    this.#fetch = fetcher;
  }

  async #call(method: string, key: string, query: Record<string, string> = {}, body: Uint8Array = Buffer.alloc(0)): Promise<Buffer> {
    const { endpoint, bucket, region, accessKeyId, secretAccessKey } = this.#target;
    const url = new URL(`${endpoint}/${escape(bucket)}${key === '' ? '/' : `/${escapePath(key)}`}`);
    const pairs = Object.entries(query).map(([k, v]) => `${escape(k)}=${escape(v)}`);
    if (pairs.length > 0) url.search = pairs.join('&');
    const headers = signedHeaders({
      method, url, headers: {}, body, region, accessKeyId, secretAccessKey, now: Date.now(),
    });
    let status: number;
    let answer: Buffer;
    try {
      const response = await this.#fetch(url, {
        method, headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(method === 'PUT' && { body: new Uint8Array(body) }),
      });
      status = response.status;
      answer = Buffer.from(await response.arrayBuffer());
    } catch (cause) {
      throw new ConnectionLostError(`The storage ${new URL(endpoint).host} does not answer`, { cause });
    }
    if (status >= 500) throw new ConnectionLostError(`The storage has a problem (${status})`);
    if (status >= 300) {
      const code = /<Code>(\w{1,80})<\/Code>/.exec(answer.toString())?.[1] ?? `status ${status}`;
      throw new StorageError(code, `The storage refused ${method} in ${bucket}: ${code}`);
    }
    return answer;
  }

  async put(key: string, body: string | Uint8Array): Promise<void> {
    await this.#call('PUT', key, {}, Buffer.from(body as Uint8Array));
  }

  get(key: string): Promise<Buffer> {
    return this.#call('GET', key);
  }

  async delete(key: string): Promise<void> {
    await this.#call('DELETE', key);
  }

  /** Sorted by name. With a delimiter, deeper objects are given as folders. */
  async list(prefix: string, { after, delimiter }: { after?: string; delimiter?: string } = {}): Promise<{ objects: S3Object[]; folders: string[] }> {
    const objects: S3Object[] = [];
    const folders: string[] = [];
    let token: string | undefined;
    do {
      const text = (await this.#call('GET', '', {
        'list-type': '2', 'encoding-type': 'url', prefix,
        ...(delimiter && { delimiter }), ...(token ? { 'continuation-token': token } : after && { 'start-after': after }),
      })).toString();
      if (!text.includes('<ListBucketResult')) throw new Error('This address answers, but it is not an S3 storage');
      for (const [, entry = ''] of text.matchAll(/<Contents>(.*?)<\/Contents>/gs)) {
        objects.push({ key: decoded(entry, 'Key'), size: Number(/<Size>(\d+)<\/Size>/.exec(entry)?.[1]) });
      }
      for (const [, entry = ''] of text.matchAll(/<CommonPrefixes>(.*?)<\/CommonPrefixes>/gs)) folders.push(decoded(entry, 'Prefix'));
      const next = text.includes('<IsTruncated>true</IsTruncated>')
        ? xmlText(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/s.exec(text)?.[1] ?? '')
        : undefined;
      if (next === '' || (next !== undefined && next === token)) throw new Error('The storage gave an incomplete list');
      token = next;
    } while (token !== undefined);
    return { objects, folders };
  }

  /** Days that new objects are locked by S3 Object Lock, or null without it. R2 does not have it. */
  async objectLockDays(): Promise<number | null> {
    let text: string;
    try {
      text = (await this.#call('GET', '', { 'object-lock': '' })).toString();
    } catch (error) {
      if (error instanceof StorageError) return null;
      throw error;
    }
    if (!text.includes('<ObjectLockEnabled>Enabled<')) return null;
    const days = Number(/<Days>(\d+)<\/Days>/.exec(text)?.[1] ?? 0);
    const years = Number(/<Years>(\d+)<\/Years>/.exec(text)?.[1] ?? 0);
    // In GOVERNANCE mode a key with one more permission can still delete.
    return /<Mode>COMPLIANCE<\/Mode>/.test(text) && days + years > 0 ? days + years * 365 : null;
  }
}

const xmlText = (text: string): string =>
  text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&apos;', "'").replaceAll('&amp;', '&');

function decoded(xml: string, tag: 'Key' | 'Prefix'): string {
  const text = new RegExp(`<${tag}>(.*?)</${tag}>`, 's').exec(xml)?.[1] ?? '';
  return decodeURIComponent(xmlText(text).replaceAll('+', '%20'));
}

/** Uses every permission that backups need, with a small object of its own (FR-32). */
export async function testAccess(bucket: S3Bucket, prefix: string): Promise<void> {
  const key = `${prefix}/.dbpilot-test-${randomUUID()}`;
  const content = randomUUID();
  const listed = async () => (await bucket.list(`${prefix}/.dbpilot-test-`)).objects.some((o) => o.key === key);
  const must = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (cause) {
      throw new Error(`dbpilot ${what}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  };
  await must('cannot write to this storage', () => bucket.put(key, content));
  const read = await must('cannot read from this storage', () => bucket.get(key));
  if (read.toString() !== content) throw new Error('This storage gave back something else than what was written');
  if (!(await must('cannot list this storage', listed))) throw new Error('This storage does not list what was written');
  await must('cannot delete from this storage', () => bucket.delete(key));
  if (await must('cannot list this storage', listed)) throw new Error('This storage still lists a deleted file');
}
