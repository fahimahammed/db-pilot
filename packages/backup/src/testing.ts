import { createHash } from 'node:crypto';

const API = 'api.cloudflare.com';
export interface LockRule {
  id: string;
  enabled: boolean;
  prefix: string;
  condition: { type: string; maxAgeSeconds?: number };
}

/** For tests only. One bucket behind the S3 API, with the part of Cloudflare's API that sets locks. */
export class FakeBucket {
  objects = new Map<string, Buffer>();
  writtenAt = new Map<string, number>();
  requests: string[] = [];
  pageSize = 1000;
  down = false;
  now: () => number = Date.now;
  /** Return an error code to refuse a request. */
  refuse: ((method: string, key: string) => string | undefined) | undefined;
  rules: LockRule[] = [];
  /** The storage accepts rules but does not follow them. */
  ignoresLocks = false;
  objectLockDays: number | null = null;
  /** Keys that were accepted. Empty means any. */
  knownKeys: string[] = [];

  isLocked(key: string): boolean {
    const written = this.writtenAt.get(key);
    if (written === undefined || this.ignoresLocks) return false;
    return this.rules.some(({ enabled, prefix, condition }) =>
      enabled && key.startsWith(prefix) &&
      (condition.type === 'Indefinite' || this.now() < written + (condition.maxAgeSeconds ?? 0) * 1000));
  }

  fetch = (async (input: string | URL, init: RequestInit = {}) => {
    if (this.down) throw new TypeError('fetch failed');
    const url = new URL(input);
    const method = init.method ?? 'GET';
    this.requests.push(`${method} ${url.pathname}${url.search}`);
    if (url.hostname === API) return this.#cloudflare(method, init);
    const error = (status: number, code: string) =>
      new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>no</Message></Error>`, { status });
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    const body = Buffer.from((init.body as Uint8Array | undefined) ?? '');
    const headers = new Headers(init.headers);
    const used = /Credential=([^/]+)\//.exec(headers.get('authorization') ?? '')?.[1] ?? '';
    if (!used || (this.knownKeys.length > 0 && !this.knownKeys.includes(used))) return error(403, 'InvalidAccessKeyId');
    if (headers.get('x-amz-content-sha256') !== createHash('sha256').update(body).digest('hex')) return error(400, 'XAmzContentSHA256Mismatch');
    const refused = this.refuse?.(method, key);
    if (refused) return error(403, refused);
    if (url.searchParams.has('object-lock')) {
      if (this.objectLockDays === null) return error(404, 'ObjectLockConfigurationNotFoundError');
      return new Response(`<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>${this.objectLockDays}</Days></DefaultRetention></Rule></ObjectLockConfiguration>`);
    }
    if (method === 'GET' && key === '') return new Response(this.#list(url.searchParams));
    if (method === 'GET') {
      const found = this.objects.get(key);
      return found ? new Response(new Uint8Array(found)) : error(404, 'NoSuchKey');
    }
    if (this.isLocked(key)) return error(409, 'ObjectLockedByBucketPolicy');
    if (method === 'PUT') {
      this.objects.set(key, body);
      this.writtenAt.set(key, this.now());
      return new Response('');
    }
    this.objects.delete(key);
    this.writtenAt.delete(key);
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  #cloudflare(method: string, init: RequestInit): Response {
    if (!new Headers(init.headers).get('authorization')?.startsWith('Bearer ')) return Response.json({ success: false }, { status: 403 });
    if (method === 'PUT') this.rules = (JSON.parse(String(init.body)) as { rules: LockRule[] }).rules;
    return Response.json({ success: true, result: { rules: this.rules } });
  }

  #list(query: URLSearchParams): string {
    const prefix = query.get('prefix') ?? '';
    const delimiter = query.get('delimiter');
    const after = query.get('continuation-token') ?? query.get('start-after') ?? '';
    const entries = [...this.objects.keys()].sort().filter((k) => k.startsWith(prefix)).map((key) => {
      const end = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      return end === -1 ? { key, folder: false } : { key: key.slice(0, end + 1), folder: true };
    });
    const unique = entries.filter((e, i) => e.key > after && entries.findIndex((other) => other.key === e.key) === i);
    const page = unique.slice(0, this.pageSize);
    const text = page.map(({ key, folder }) => {
      const name = encodeURIComponent(key).replaceAll('%2F', '/');
      return folder
        ? `<CommonPrefixes><Prefix>${name}</Prefix></CommonPrefixes>`
        : `<Contents><Key>${name}</Key><LastModified>${new Date(this.writtenAt.get(key) ?? 0).toISOString()}</LastModified><Size>${this.objects.get(key)?.length}</Size></Contents>`;
    }).join('');
    const more = unique.length > page.length;
    return `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)?.key}</NextContinuationToken>` : ''}${text}</ListBucketResult>`;
  }
}

const iso = (t: number): string => new Date(t * 1000).toISOString().replace(/\.\d+/, '');
const digits = (t: number): string => iso(t).replace(/\D/g, '');

/** The files that PBM writes for a finished physical backup. Times are in seconds. */
export function writeBackup(storage: FakeBucket, prefix: string, replicaSet: string, at: number, changes: object = {}): string {
  const name = iso(at);
  const put = (key: string, body: string) => {
    storage.objects.set(`${prefix}/${key}`, Buffer.from(body));
    storage.writtenAt.set(`${prefix}/${key}`, at * 1000);
  };
  put(`${name}/${replicaSet}/WiredTiger.s2`, 'data');
  put(`${name}.pbm.json`, JSON.stringify({
    type: 'physical', name, status: 'done', mongodb_version: '8.0.40-17', size: 4_000_000, size_uncompressed: 9_000_000, pbm_version: '2.17.1',
    start_ts: at, last_write_ts: { T: at, I: 3 }, replsets: [{ name: replicaSet }], ...changes,
  }));
  return name;
}

/** One file for each minute, as with `pitr.oplogSpanMin: 1`. */
export function writeOplog(storage: FakeBucket, prefix: string, replicaSet: string, from: number, to: number): void {
  for (let at = from; at < to; at += 60) {
    const end = Math.min(at + 60, to);
    const key = `${prefix}/pbmPitr/${replicaSet}/${digits(at).slice(0, 8)}/${digits(at)}-1.${digits(end)}-1.oplog.s2`;
    storage.objects.set(key, Buffer.from('oplog'));
    storage.writtenAt.set(key, end * 1000);
  }
}
