/**
 * One place that knows how to take a credential of any kind, prove it works,
 * and store it on an account.
 *
 * Both entry points need exactly this: the console form and the connect CLI.
 * Keeping it in one function means a new credential kind, a changed validation
 * rule, or a different storage call is a single edit rather than a hunt through
 * two handlers that had drifted apart.
 */
import { verifyClaudeCredential, verifyCodexCredential, verifyFly, type VerifyResult } from '../adapters/providers/verify.ts';
import type { TenantStore } from './store.ts';

/** The credential kinds an account can connect. */
export const CONNECT_KINDS = ['codex_chatgpt', 'codex_api_key', 'claude_oauth', 'claude_api_key', 'fly'] as const;
export type ConnectKind = (typeof CONNECT_KINDS)[number];

export function isConnectKind(v: unknown): v is ConnectKind {
  return typeof v === 'string' && (CONNECT_KINDS as readonly string[]).includes(v);
}

export interface FlyTarget {
  /** Sandbox app to launch machines in; defaults to a per-account name. */
  app?: string;
  /** Image to launch; falls back to the deployment default. */
  image?: string;
  defaultImage?: string;
}

/**
 * Verify a credential against its provider and store it. Returns the verifier's
 * verdict; the caller decides how to report it. Nothing is stored unless the
 * provider accepted the credential, and a credential the store could not keep
 * rejects rather than reporting success.
 */
export async function connectCredential(
  tenant: TenantStore,
  login: string,
  kind: ConnectKind,
  secret: string,
  fly: FlyTarget = {},
): Promise<VerifyResult> {
  if (!secret) return { ok: false, detail: 'No credential provided.' };

  if (kind === 'codex_chatgpt' || kind === 'codex_api_key') {
    const k = kind === 'codex_chatgpt' ? 'chatgpt_token' : 'openai_api_key';
    const v = await verifyCodexCredential(k, secret);
    if (v.ok) await tenant.setCodexCredential(login, k, secret);
    return v;
  }

  if (kind === 'claude_oauth' || kind === 'claude_api_key') {
    const k = kind === 'claude_oauth' ? 'claude_oauth_token' : 'anthropic_api_key';
    const v = await verifyClaudeCredential(k, secret);
    if (v.ok) await tenant.setAccountCredential(login, k, secret);
    return v;
  }

  const app = fly.app?.trim() || `${login.toLowerCase()}-quellbot-sandbox`;
  const image = fly.image?.trim() || fly.defaultImage?.trim() || '';
  if (!image) return { ok: false, detail: 'This deployment has no sandbox image configured.' };
  const v = await verifyFly(secret, app);
  if (v.ok) await tenant.setAccountFly(login, secret, app, image);
  return v;
}
