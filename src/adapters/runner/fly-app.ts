/**
 * The Fly Machines API: one fetch wrapper, and creating the sandbox app.
 *
 * Onboarding is a token and nothing else: the user never runs `fly apps create`,
 * so whichever run reaches their account first has to create the sandbox app.
 * Doing that in the one place every sandbox starts from is what stops a prompt
 * run and a fix run disagreeing about it (a prompt run that skipped it failed
 * with "app not found" for anyone who had never run a fix).
 */
import { logger } from '../../shared/log.ts';

export const MACHINES_API = 'https://api.machines.dev/v1';

/** One request to the Machines API, returning the raw response. */
export function flyRequest(token: string, path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(`${MACHINES_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Call the Machines API, throwing with the response body on a non-2xx. */
export async function flyApi<T>(token: string, path: string, method: string, body?: unknown): Promise<T> {
  const res = await flyRequest(token, path, method, body);
  const text = await res.text();
  if (!res.ok) throw new Error(`Fly ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Create the sandbox app in the user's Fly org if it isn't there yet.
 * Best-effort: if creation fails the caller's own machine-create surfaces the
 * real error, which is more useful than a second one from here.
 */
export async function ensureFlyApp(
  token: string,
  app: string,
  opts: { orgSlug?: string | undefined; log?: (m: string) => void } = {},
): Promise<void> {
  const log = opts.log ?? logger('fly').info;
  try {
    await flyApi(token, `/apps/${app}`, 'GET');
    return; // already there
  } catch {
    /* 404 -> create below */
  }
  try {
    await flyApi(token, '/apps', 'POST', { app_name: app, org_slug: opts.orgSlug ?? 'personal' });
    log(`created sandbox app ${app}`);
  } catch (e) {
    log(`could not check the sandbox app: ${(e as Error).message.slice(0, 120)}`);
  }
}
