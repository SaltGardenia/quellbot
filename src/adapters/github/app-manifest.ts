/**
 * The GitHub App quellbot needs, as a GitHub App manifest, and the one call
 * that turns a finished manifest flow into the App's credentials.
 *
 * GitHub's manifest flow: a page posts this manifest to github.com, the person
 * confirms the App there, and GitHub redirects back with a one-time code. The
 * code, exchanged within an hour, returns the new App's id, private key,
 * webhook secret and OAuth client. See
 * https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 *
 * The permissions and events below are the single source of truth for what
 * the App asks for. The setup page posts them and `quellbot doctor` compares a
 * live App against them, so a feature that needs a new permission changes it
 * here and both follow.
 */

/**
 * What the App holds, each the least the code needs. These are the control
 * plane's permissions: a runner never gets them. A runner is handed a token
 * narrowed to `contents: read` on the one repository it works on, and posts
 * its changes back for the control plane to gate and commit.
 *
 * Repository permissions:
 *  - contents: write. Read files and `.github/quellbot.yml`, compare commits,
 *    list releases, and, after the policy gate passes, create the build's
 *    commit on its own `quellbot/` branch (deleting the branch afterwards).
 *  - issues: write. React with eyes, post and edit comments, add labels.
 *  - pull_requests: write. Open the pull request for a build, submit reviews
 *    and inline comments, reply in review threads, resolve fixed threads.
 *  - checks: read. Read the failing checks a review leads with.
 *  - actions: read. Read the failed jobs and their logs for CI triage.
 *  - metadata: read. Required by GitHub for every App; also collaborator
 *    permission checks (only writers may start a run).
 *
 * Organisation permission:
 *  - members: read. Console sign-in for an organisation is by membership,
 *    checked with that organisation's installation token.
 *
 * Account permission:
 *  - email_addresses: read. Sign-in reads the user's verified address for
 *    the optional alert email.
 *
 * Never `workflows`: quellbot must not be able to change CI (invariant 6), and
 * without this permission GitHub itself rejects such a change.
 */
export const APP_PERMISSIONS: Readonly<Record<string, 'read' | 'write'>> = {
  contents: 'write',
  issues: 'write',
  pull_requests: 'write',
  checks: 'read',
  actions: 'read',
  metadata: 'read',
  members: 'read',
  email_addresses: 'read',
};

/** The webhook events the server routes (src/webhooks/route.ts). */
export const APP_EVENTS: readonly string[] = [
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review_comment',
  'release',
  'workflow_run',
];

/** Where each part of the flow lands, all derived from PUBLIC_URL. */
export function appUrls(publicUrl: string): { webhook: string; redirect: string; signInCallback: string; setup: string } {
  const base = publicUrl.replace(/\/+$/, '');
  return {
    webhook: `${base}/webhooks/github`,
    redirect: `${base}/setup/github-app/callback`,
    signInCallback: `${base}/auth/github/callback`,
    setup: `${base}/app/setup`,
  };
}

export interface AppManifest {
  name: string;
  url: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  callback_urls: string[];
  setup_url: string;
  setup_on_update: boolean;
  public: boolean;
  request_oauth_on_install: boolean;
  default_permissions: Record<string, string>;
  default_events: string[];
}

/**
 * The manifest for one instance. The App is private (only its owner account
 * can install it), which is what a single-team instance wants.
 */
export function appManifest(publicUrl: string, name: string): AppManifest {
  const urls = appUrls(publicUrl);
  return {
    name,
    url: publicUrl.replace(/\/+$/, ''),
    hook_attributes: { url: urls.webhook, active: true },
    redirect_url: urls.redirect,
    callback_urls: [urls.signInCallback],
    setup_url: urls.setup,
    setup_on_update: false,
    public: false,
    request_oauth_on_install: false,
    default_permissions: { ...APP_PERMISSIONS },
    default_events: [...APP_EVENTS],
  };
}

/** A GitHub login or organisation name: letters, digits and single hyphens. */
const OWNER = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

export function isOwnerName(v: string): boolean {
  return OWNER.test(v);
}

/**
 * Where the manifest is posted: the signed-in person's own account, or an
 * organisation they administer. Anything but a valid owner name falls back to
 * the personal account rather than building a URL from free text.
 */
export function manifestPostUrl(state: string, org?: string): string {
  const path = org && isOwnerName(org) ? `/organizations/${org}/settings/apps/new` : '/settings/apps/new';
  return `https://github.com${path}?state=${encodeURIComponent(state)}`;
}

/** What the code exchange returns, reduced to what an instance needs. */
export interface AppCredentials {
  id: number;
  slug: string;
  name: string;
  owner: string;
  htmlUrl: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string | null;
  pem: string;
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/**
 * Exchange the manifest flow's one-time code for the new App's credentials.
 * The endpoint needs no authentication: the code itself is the capability,
 * which is why the setup page binds it to the browser that started the flow.
 */
export async function convertManifestCode(code: string, fetchFn: Fetch = fetch): Promise<AppCredentials> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) throw new Error('that is not a manifest code GitHub would send');
  const res = await fetchFn(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'quellbot', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to the code exchange: ${text.slice(0, 200)}`);
  const d = JSON.parse(text) as {
    id?: number;
    slug?: string;
    name?: string;
    owner?: { login?: string };
    html_url?: string;
    client_id?: string;
    client_secret?: string;
    webhook_secret?: string | null;
    pem?: string;
  };
  if (!d.id || !d.slug || !d.pem || !d.client_id || !d.client_secret) throw new Error('GitHub returned an incomplete App');
  return {
    id: d.id,
    slug: d.slug,
    name: d.name ?? d.slug,
    owner: d.owner?.login ?? '',
    htmlUrl: d.html_url ?? `https://github.com/apps/${d.slug}`,
    clientId: d.client_id,
    clientSecret: d.client_secret,
    webhookSecret: d.webhook_secret ?? null,
    pem: d.pem,
  };
}

/**
 * The environment variables an instance reads for these credentials, in the
 * order an env file lists them. The private key is folded onto one line with
 * literal `\n`, the form the server unfolds (src/config/server-env.ts) and the
 * one both `.env` loaders and `fly secrets set` accept unchanged.
 */
export function appEnvVars(c: AppCredentials): Array<[name: string, value: string]> {
  const vars: Array<[string, string]> = [
    ['GITHUB_APP_ID', String(c.id)],
    ['GITHUB_APP_SLUG', c.slug],
    ['GITHUB_APP_CLIENT_ID', c.clientId],
    ['GITHUB_OAUTH_CLIENT_SECRET', c.clientSecret],
  ];
  if (c.webhookSecret) vars.push(['GITHUB_WEBHOOK_SECRET', c.webhookSecret]);
  vars.push(['GITHUB_APP_PRIVATE_KEY', c.pem.trim().replace(/\r?\n/g, '\\n')]);
  return vars;
}

/**
 * What a live App lacks against what quellbot needs: permissions it does not
 * have at the needed level, and events it is not subscribed to.
 */
export function appGaps(
  live: { permissions?: Record<string, string> | undefined; events?: readonly string[] | undefined },
  need: { permissions: Readonly<Record<string, string>>; events: readonly string[] } = {
    permissions: APP_PERMISSIONS,
    events: APP_EVENTS,
  },
): { permissions: string[]; events: string[] } {
  const rank = (level: string | undefined): number => (level === 'admin' ? 3 : level === 'write' ? 2 : level === 'read' ? 1 : 0);
  const permissions = Object.entries(need.permissions)
    .filter(([name, level]) => rank(live.permissions?.[name]) < rank(level))
    .map(([name, level]) => `${name}: ${level}`);
  const have = new Set(live.events ?? []);
  const events = need.events.filter((e) => !have.has(e));
  return { permissions, events };
}
