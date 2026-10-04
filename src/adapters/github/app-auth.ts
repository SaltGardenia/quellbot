/**
 * GitHub App authentication with node built-ins only (no Octokit dependency):
 * mint the App JWT (RS256), exchange it for a per-installation access token,
 * and enumerate installations. A token a runner receives is minted per run,
 * for the one repository it works on, with read-only access.
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

/** Mint a short-lived App JWT (<= 10 min) signed with the App private key. */
export function mintAppJwt(appId: string, privateKeyPem: string, nowSec: number): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = { iat: nowSec - 60, exp: nowSec + 540, iss: appId };
  const signingInput = `${b64url(header)}.${b64url(payload)}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKeyPem, 'base64url');
  return `${signingInput}.${signature}`;
}

async function ghApi<T>(path: string, bearer: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'quellbot',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export interface AppInfo {
  id: number;
  slug: string;
  name: string;
  /** The user or organisation that owns the App registration. */
  owner?: { login: string; type?: string } | null;
  /** The permissions the App holds, e.g. `{ contents: 'write' }`. */
  permissions?: Record<string, string>;
  /** The webhook events it is subscribed to. */
  events?: string[];
}

/** The App's webhook settings, as GitHub holds them. */
export interface AppHookConfig {
  url?: string;
  content_type?: string;
  insecure_ssl?: string;
}

/** One recent webhook delivery from GitHub to the App's webhook URL. */
export interface HookDelivery {
  id: number;
  delivered_at: string;
  event: string;
  action?: string | null;
  status: string;
  status_code: number;
  redelivery?: boolean;
}

export interface Installation {
  id: number;
  /** The user or organisation the App is installed on. `type` is `User` or `Organization`. */
  account: { login: string; type?: string };
  repository_selection: 'all' | 'selected';
}

export interface InstallationToken {
  token: string;
  expires_at: string;
}

export interface InstalledRepo {
  full_name: string;
  private: boolean;
  pushed_at?: string | null; // last push time; used to order repos like GitHub does
}

export function getApp(jwt: string): Promise<AppInfo> {
  return ghApi<AppInfo>('/app', jwt);
}

export async function listInstallations(jwt: string): Promise<Installation[]> {
  // GitHub pages this at 30 by default; past that an account would look
  // uninstalled to every console page, so walk every page.
  const all: Installation[] = [];
  for (let page = 1; page <= 500; page++) {
    // bound only against a misbehaving API, 50k installs
    const batch = await ghApi<Installation[]>(`/app/installations?per_page=100&page=${page}`, jwt);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

export function getAppHookConfig(jwt: string): Promise<AppHookConfig> {
  return ghApi<AppHookConfig>('/app/hook/config', jwt);
}

/** The most recent deliveries, newest first (GitHub keeps a few days of them). */
export function listHookDeliveries(jwt: string, perPage = 50): Promise<HookDelivery[]> {
  return ghApi<HookDelivery[]>(`/app/hook/deliveries?per_page=${perPage}`, jwt);
}

/**
 * Narrows an installation token below the App's own permissions. GitHub
 * accepts repository names (without the owner) and a permission map; both
 * can only take away from what the installation grants, never add to it.
 */
export interface TokenScope {
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
}

/**
 * An installation access token. Without a scope it carries every permission
 * the App has, on every repository in the installation: that is the control
 * plane's own token and never leaves it. A token that goes to a runner is
 * always minted with a scope.
 */
export function createInstallationToken(jwt: string, installationId: number, scope?: TokenScope): Promise<InstallationToken> {
  return ghApi<InstallationToken>(`/app/installations/${installationId}/access_tokens`, jwt, 'POST', scope);
}

export async function listInstallationRepos(installationToken: string): Promise<{ repositories: InstalledRepo[] }> {
  // Paginate: the installation-repositories endpoint caps at 100 per page, so a
  // single call silently truncates for accounts with 100+ accessible repos.
  const repositories: InstalledRepo[] = [];
  for (let page = 1; page <= 50; page++) {
    const r = await ghApi<{ total_count?: number; repositories?: InstalledRepo[] }>(
      `/installation/repositories?per_page=100&page=${page}`,
      installationToken,
    );
    const batch = r.repositories ?? [];
    repositories.push(...batch);
    if (batch.length < 100 || repositories.length >= (r.total_count ?? repositories.length)) break;
  }
  return { repositories };
}

/**
 * Whether `user` is a member of `org`, asked with that organisation's
 * installation token. GitHub answers 204 for a member and 404 for anyone else.
 * Any other answer throws: most often the App lacks the organisation
 * "Members: read" permission, and guessing either way would be wrong.
 */
export async function isOrgMember(installationToken: string, org: string, user: string): Promise<boolean> {
  const res = await fetch(`https://api.github.com/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(user)}`, {
    headers: {
      Authorization: `Bearer ${installationToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'quellbot',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
  await res.body?.cancel();
  if (res.status === 204) return true;
  if (res.status === 404 || res.status === 302) return false;
  throw new Error(`GitHub GET /orgs/${org}/members/${user} -> ${res.status}`);
}

/** Read the App private key from the path in the deployment env. */
export function loadPrivateKey(path: string): string {
  return readFileSync(path, 'utf8');
}
