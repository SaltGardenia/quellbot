/**
 * Secret redaction for logs and for the `detail` of recorded run events.
 *
 * A deny-list of secret-shaped patterns is intentionally broad: better to
 * redact a harmless string than to leak a token. Applied by the logger's
 * serializer and before any run_events write.
 */

/**
 * An OpenAI API key: a project (`sk-proj-`), service account (`sk-svcacct-`),
 * admin (`sk-admin-`) or older `sk-None-` key, or a legacy user key (`sk-`
 * then 32 or more letters and digits). The policy gate's secret scan uses the
 * same pattern, so a key that is redacted from a log is also refused in a diff.
 * The leading word boundary keeps words that merely end in "sk" (task-, disk-)
 * out of it.
 */
export const OPENAI_KEY = /\bsk-(?:(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})/;

/**
 * An Anthropic key of any type: `sk-ant-<type>-<body>`, such as a subscription
 * token (`sk-ant-oat01-`), an API key (`sk-ant-api03-`) or a `sk-ant-usr` key.
 * The type is left open, so a new one is covered the day it appears. A type
 * without a version number needs a longer body, which keeps ordinary words
 * after `sk-ant-` out of it. The policy gate's secret scan uses the same
 * pattern, as it does for OPENAI_KEY.
 */
export const ANTHROPIC_KEY = /sk-ant-(?:[a-z]+\d+-[A-Za-z0-9_-]{10,}|[a-z]+-[A-Za-z0-9_-]{20,})/;

const PATTERNS: readonly RegExp[] = [
  new RegExp(ANTHROPIC_KEY.source, 'g'), // Anthropic key, any type
  new RegExp(OPENAI_KEY.source, 'g'), // OpenAI API key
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
