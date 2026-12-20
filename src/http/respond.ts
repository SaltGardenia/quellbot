/**
 * Small response helpers shared by every route, so a status, a content type
 * and a length are always written the same way.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readCappedBody } from './body.ts';

/** Write a JSON response with an exact content length. */
export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/** A permanent redirect. */
export function redirect(res: ServerResponse, location: string, status = 301): void {
  res.writeHead(status, { location });
  res.end();
}

/** A review result or a pasted credential; nothing here is legitimately bigger. */
export const MAX_BODY_BYTES = 2_000_000;

/** Read a request body as UTF-8 text, refusing anything over `maxBytes`. */
export async function readTextBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return (await readCappedBody(req, maxBytes)).toString('utf8');
}

/** The value of a `?token=` query parameter, or ''. */
export function queryToken(url: string): string {
  return new URL(url, 'http://x').searchParams.get('token') ?? '';
}
