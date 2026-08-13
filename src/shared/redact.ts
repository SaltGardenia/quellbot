/**
 * Secret redaction for logs and ledger `detail` fields (Constitution I, R24).
 *
 * A deny-list of secret-shaped patterns is intentionally broad: better to
 * redact a harmless string than to leak a token. Applied by the logger's
 * serializer and before any run_events write.
 */

const PATTERNS: readonly RegExp[] = [
  /sk-ant-oat01-[A-Za-z0-9_-]{10,}/g, // Claude subscription OAuth token
  /sk-ant-api\d\d-[A-Za-z0-9_-]{10,}/g, // Anthropic API key
  /gh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_)
  /github_pat_[A-Za-z0-9_]{20,}/g, // fine-grained PAT
  /\b[A-Za-z0-9._-]*(?:bearer)\s+[A-Za-z0-9._-]{16,}/gi, // "Bearer <token>"
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const REDACTED = '[REDACTED]';

/** Redact secret-shaped substrings from a single string. */
export function redactString(input: string): string {
  let out = input;
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/**
 * Deep-redact an arbitrary JSON-serializable value. Object keys whose name
 * suggests a secret are dropped entirely; string values are pattern-scrubbed.
 */
const SECRET_KEY = /(secret|token|password|credential|authorization|api[-_]?key|private[-_]?key)/i;

export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? REDACTED : redactDeep(v);
    }
    return out as T;
  }
  return value;
}
