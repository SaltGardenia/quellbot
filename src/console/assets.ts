/**
 * The console's stylesheet and script, served as real files.
 *
 * Both are read once at boot and never change while the process runs, so each
 * URL carries a hash of its content: a browser may cache it for a year, and a
 * release with different bytes gets a different URL. They are served from the
 * console's own origin, which the Content Security Policy already allows.
 */
import type { ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export interface Asset {
  /** Where the page links it, hash included. */
  href: string;
  body: string;
  type: string;
  hash: string;
}

const read = (name: string): string => readFileSync(new URL(`./assets/${name}`, import.meta.url), 'utf8');

function asset(name: string, type: string, body: string): Asset {
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 16);
  return { href: `/app/assets/${name}?v=${hash}`, body, type, hash };
}

/**
 * The design tokens come first, then the console's own rules. The tokens stay
 * a separate file because the marketing site links the same one.
 */
export const CONSOLE_CSS = asset('console.css', 'text/css; charset=utf-8', `${read('tokens.css')}\n${read('console.css')}`);
export const CONSOLE_JS = asset('console.js', 'text/javascript; charset=utf-8', read('console.js'));

const BY_PATH: Record<string, Asset> = {
  '/app/assets/console.css': CONSOLE_CSS,
  '/app/assets/console.js': CONSOLE_JS,
};

/** The paths the assets are served at, without their version query. */
export const ASSET_PATHS = Object.keys(BY_PATH);

/**
 * Answer a request for one of the assets. Only a request naming the current
 * hash is cached for good: an old or missing hash still gets the file, but the
 * browser must check again next time.
 */
export function serveAsset(path: string, version: string | null, res: ServerResponse): void {
  const a = BY_PATH[path];
  if (!a) throw new Error(`not a console asset: ${path}`);
  res.writeHead(200, {
    'content-type': a.type,
    'content-length': Buffer.byteLength(a.body),
    'cache-control': version === a.hash ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(a.body);
}
