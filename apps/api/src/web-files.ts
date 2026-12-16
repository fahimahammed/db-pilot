import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { App } from './app.ts';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
/** The console loads only its own files and talks only to this controller. */
const POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "connect-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

export interface WebFiles {
  page: Buffer;
  assets: { url: string; type: string; body: Buffer }[];
}

/** Reads the built console into memory, so no request can name a file on this computer. */
export function loadWebFiles(dir: string): WebFiles | null {
  const page = join(dir, 'index.html');
  if (!existsSync(page)) return null;
  const assetsDir = join(dir, 'assets');
  const names = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  return {
    page: readFileSync(page),
    assets: names.flatMap((name) => {
      const type = TYPES[extname(name)];
      return type ? [{ url: `/assets/${name}`, type, body: readFileSync(join(assetsDir, name)) }] : [];
    }),
  };
}

export function assetRoutes(app: App, web: WebFiles): void {
  for (const { url, type, body } of web.assets) {
    app.get(url, { config: { access: 'public' }, schema: { hide: true } }, async (_req, reply) =>
      reply
        .type(type)
        // The name changes with the content.
        .header('cache-control', 'public, max-age=31536000, immutable')
        .send(body),
    );
  }
}

/** The console has its own addresses, such as /servers. They all get the same page. */
export function isPage(req: FastifyRequest): boolean {
  const path = req.url.split('?')[0] ?? '';
  return req.method === 'GET' && !/^\/(api|assets)(\/|$)/.test(path) && !/[.%]/.test(path);
}

export function addSecurityHeaders(reply: FastifyReply): void {
  reply
    .header('content-security-policy', POLICY)
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'no-referrer')
    .header('cross-origin-opener-policy', 'same-origin');
  if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
}
