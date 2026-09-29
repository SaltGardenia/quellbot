/**
 * Cryptographic helpers, built on node:crypto only (zero external deps,
 * portable anywhere).
 *
 * It covers: SHA-256 hashing (gateway token lookup), timing-safe comparison
 * (webhook HMAC), random token generation, a small HMAC-signed cookie for the
 * console session, and AES-256-GCM encryption of the model and runner
 * credentials each account connects, which are stored encrypted at rest under
 * the deployment's SECRET_KEY.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** SHA-256 of a string or buffer, returned as raw bytes. */
export function sha256(input: string | Uint8Array): Buffer {
  return createHash('sha256').update(input).digest();
}

/** SHA-256 as lowercase hex. */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** A 256-bit URL-safe random token (used for per-run gateway tokens). */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Constant-time string comparison. Returns false (never throws) on length
 * mismatch, so callers cannot use timing or exceptions as an oracle.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    // Compare against self to keep the work constant, then fail.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/**
 * Verify a GitHub webhook signature (`X-Hub-Signature-256: sha256=<hex>`).
 * The comparison is timing-safe and tolerant of a missing/malformed header.
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: string | Uint8Array,
  signatureHeader: string | undefined | null,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeEqualStr(signatureHeader, expected);
}

/**
 * Sign a value into a tamper-evident cookie string: `<value>.<hmac>`.
 * Used for the console's sign-in session.
 */
export function signCookie(value: string, secret: string): string {
  const mac = createHmac('sha256', secret).update(value).digest('base64url');
  return `${value}.${mac}`;
}

/** Verify and unwrap a cookie produced by {@link signCookie}. */
export function verifyCookie(cookie: string, secret: string): string | null {
  const dot = cookie.lastIndexOf('.');
  if (dot <= 0) return null;
  const value = cookie.slice(0, dot);
  const mac = cookie.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(value).digest('base64url');
  return timingSafeEqualStr(mac, expected) ? value : null;
}

/** Derive a 32-byte key from an arbitrary secret string (for AES-256-GCM). */
function keyFrom(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/**
 * Encrypt a tenant secret (a model or runner credential) at rest with AES-256-GCM. Returns
 * `iv.tag.ciphertext`, all base64url. The key is derived from the deployment
 * SECRET_KEY; only the control plane can decrypt.
 */
export function encryptSecret(plaintext: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

/** Decrypt a value produced by {@link encryptSecret}; null on any tampering. */
export function decryptSecret(payload: string, secret: string): string | null {
  const [ivB64, tagB64, dataB64] = payload.split('.');
  if (!ivB64 || !tagB64 || !dataB64) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
