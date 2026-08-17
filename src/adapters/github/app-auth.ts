/**
 * GitHub App authentication with node built-ins only (no Octokit dependency):
 * mint the App JWT (RS256), exchange it for a per-installation access token,
 * and enumerate installations. This is the real least-privilege token path
 * (R6/R13): installation tokens are minted per run and scoped to the repo.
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

async function ghApi<T>(path: string, bearer: string, method = 'GET'): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'quellbot',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export interface AppInfo {
  id: number;
  slug: string;
  name: string;
}

export interface Installation {
  id: number;
  account: { login: string };
  repository_selection: 'all' | 'selected';
}

export interface InstallationToken {
  token: string;
  expires_at: string;
}

export interface InstalledRepo {
  full_name: string;
  private: boolean;
}

export function getApp(jwt: string): Promise<AppInfo> {
  return ghApi<AppInfo>('/app', jwt);
}

export function listInstallations(jwt: string): Promise<Installation[]> {
  return ghApi<Installation[]>('/app/installations', jwt);
}

export function createInstallationToken(jwt: string, installationId: number): Promise<InstallationToken> {
  return ghApi<InstallationToken>(`/app/installations/${installationId}/access_tokens`, jwt, 'POST');
}

export function listInstallationRepos(installationToken: string): Promise<{ repositories: InstalledRepo[] }> {
  return ghApi<{ repositories: InstalledRepo[] }>('/installation/repositories', installationToken);
}

/** Read the App private key from the path in the deployment env. */
export function loadPrivateKey(path: string): string {
  return readFileSync(path, 'utf8');
}
