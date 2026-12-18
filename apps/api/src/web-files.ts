import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { App } from './app.ts';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
/** The console loads only its own files and talks only to this controller. */
const POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "connect-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

export interface WebFiles {
  page: Buffer;
  assets: { url: string; type: string; body: Buffer; cache: string }[];
}

/**
 * The folders of the built console that are served. A file in `assets` has its content in its name,
 * so it never changes. The logo and icons in `brand` keep their names, so browsers check them daily.
 */
const FOLDERS = [
  { name: 'assets', cache: 'public, max-age=31536000, immutable' },
  { name: 'brand', cache: 'public, max-age=86400' },
];

/** Reads the built console into memory, so no request can name a file on this computer. */
export function loadWebFiles(dir: string): WebFiles | null {
  const page = join(dir, 'index.html');
  if (!existsSync(page)) return null;
  return {
    page: readFileSync(page),
    assets: FOLDERS.flatMap(({ name: folder, cache }) => {
      const from = join(dir, folder);
      const names = existsSync(from) ? readdirSync(from) : [];
      return names.flatMap((name) => {
        const type = TYPES[extname(name)];
        return type ? [{ url: `/${folder}/${name}`, type, body: readFileSync(join(from, name)), cache }] : [];
      });
    }),
  };
}

export function assetRoutes(app: App, web: WebFiles): void {
  for (const { url, type, body, cache } of web.assets) {
    app.get(url, { config: { access: 'public' }, schema: { hide: true } }, async (_req, reply) =>
      reply.type(type).header('cache-control', cache).send(body),
    );
  }
}

/** The console has its own addresses, such as /servers. They all get the same page. */
export function isPage(req: FastifyRequest): boolean {
  const path = req.url.split('?')[0] ?? '';
  return req.method === 'GET' && !/^\/(api|assets|brand)(\/|$)/.test(path) && !/[.%]/.test(path);
}

export function addSecurityHeaders(reply: FastifyReply): void {
  reply
    .header('content-security-policy', POLICY)
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'no-referrer')
    .header('cross-origin-opener-policy', 'same-origin');
  if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
}
