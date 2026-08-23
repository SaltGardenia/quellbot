/**
 * The Fly Machines API surface both runners share.
 *
 * Onboarding is a token and nothing else: the user never runs `fly apps create`,
 * so whichever runner reaches their account first has to create the sandbox app.
 * Keeping that in one place is what stops the two paths disagreeing — the fix
 * runner created the app and the prompt runner did not, so flipping reviews onto
 * the user's machine failed with "app not found" for anyone who had never run a
 * fix.
 */
export const MACHINES_API = 'https://api.machines.dev/v1';

/** Call the Machines API, throwing with the response body on a non-2xx. */
export async function flyApi<T>(
  token: string,
  path: string,
  method: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${MACHINES_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Fly ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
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
  opts: { orgSlug?: string; log?: (m: string) => void } = {},
): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(m));
  try {
    await flyApi(token, `/apps/${app}`, 'GET');
    return; // already there
  } catch { /* 404 -> create below */ }
  try {
    await flyApi(token, '/apps', 'POST', { app_name: app, org_slug: opts.orgSlug ?? 'personal' });
    log(`  [fly] created sandbox app ${app}`);
  } catch (e) {
    log(`  [fly] ensureApp: ${(e as Error).message.slice(0, 120)}`);
  }
}
