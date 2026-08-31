/**
 * Bounded request-body reading.
 *
 * Buffering a body without a limit means any caller can decide how much memory
 * the process allocates, and a handful of concurrent large POSTs is enough to
 * OOM the control-plane machine. Every endpoint here has a known, small
 * legitimate body size, so the cap costs nothing real.
 */
import type { IncomingMessage } from 'node:http';

export class BodyTooLarge extends Error {
  constructor(readonly limit: number) {
    super('body_too_large');
  }
}

/**
 * Read the whole body, or throw {@link BodyTooLarge} as soon as it goes over.
 *
 * The size is measured from the bytes that actually arrive, never from
 * Content-Length: that header is a claim by the sender, and a chunked request
 * is not required to send one at all. The socket is destroyed on overflow so a
 * sender cannot keep pushing into a request we have already given up on.
 */
export async function readCappedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      req.destroy();
      throw new BodyTooLarge(maxBytes);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** One part of a multipart body. `filename` present means it was a file input. */
export interface MultipartPart {
  name: string;
  filename?: string;
  data: Buffer;
}

/**
 * The boundary a multipart/form-data request declared, or null.
 *
 * Null for any other content type, which is the caller's cue to refuse rather
 * than to guess: a body whose framing we cannot read is not a form.
 */
export function multipartBoundary(contentType: string | undefined): string | null {
  if (!contentType || !/^multipart\/form-data\b/i.test(contentType)) return null;
  const m = /;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const b = (m?.[1] ?? m?.[2] ?? '').trim();
  // RFC 2046 caps a boundary at 70 characters. Anything longer is not a boundary
  // we have to honour, and refusing it keeps the scan below bounded.
  return b && b.length <= 70 ? b : null;
}

/**
 * Split an ALREADY-BOUNDED multipart body into its parts.
 *
 * Takes a Buffer rather than a stream on purpose: the only caller reads through
 * {@link readCappedBody}, so the memory this touches is capped before parsing
 * begins and there is no path here that can be handed unbounded input.
 *
 * Deliberately small. It understands `name` and `filename` on
 * Content-Disposition and nothing else: no RFC 2231 encoding, no nested
 * multipart, no quoted-pair escapes. A part it cannot read is dropped, never
 * guessed at, and `maxParts` stops a body made entirely of empty parts from
 * costing anything.
 */
export function parseMultipart(body: Buffer, boundary: string, maxParts = 16): MultipartPart[] {
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  const parts: MultipartPart[] = [];
  let at = body.indexOf(delim);
  while (at >= 0 && parts.length < maxParts) {
    const start = at + delim.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // closing "--"
    const next = body.indexOf(delim, start);
    if (next < 0) break;
    let seg = body.subarray(start, next);
    if (seg[0] === 0x0d && seg[1] === 0x0a) seg = seg.subarray(2);
    if (seg.length >= 2 && seg[seg.length - 2] === 0x0d && seg[seg.length - 1] === 0x0a) seg = seg.subarray(0, seg.length - 2);
    const sep = seg.indexOf('\r\n\r\n');
    at = next;
    if (sep < 0) continue;
    const headers = seg.subarray(0, sep).toString('latin1');
    const disposition = /content-disposition:[^\r\n]*/i.exec(headers)?.[0] ?? '';
    const name = /;\s*name="([^"]*)"/i.exec(disposition)?.[1];
    if (name === undefined) continue;
    const filename = /;\s*filename="([^"]*)"/i.exec(disposition)?.[1];
    parts.push({ name, ...(filename !== undefined ? { filename } : {}), data: seg.subarray(sep + 4) });
  }
  return parts;
}
