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
  readonly limit: number;

  constructor(limit: number) {
    super('body_too_large');
    this.limit = limit;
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
