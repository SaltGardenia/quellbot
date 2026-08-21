/**
 * Least-privilege environment for the review/CI-triage/reply CLIs.
 *
 * These CLIs (`claude`, `codex`) run on the control-plane host, which carries
 * the deployment secrets (DATABASE_URL, SECRET_KEY, the GitHub App private key,
 * the Fly token, the webhook secret), and they run under bypassed CLI approvals
 * on fully untrusted input (PR diffs, CI log tails, attacker-controlled
 * comments). None of those secrets is anything the CLI needs. So instead of
 * inheriting the whole process env and deleting a few known names (a denylist a
 * future secret would slip past), we forward only an allowlist of safe system
 * vars and inject the model auth explicitly at the call site.
 */
const CLI_ENV_ALLOW = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD',
  'LANG', 'LANGUAGE', 'TERM',
  'TMPDIR', 'TMP', 'TEMP',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
]);

/**
 * Return a fresh env holding only the allowlisted system vars (plus locale
 * LC_*) from `base`. Never carries the control plane's app secrets. Callers
 * add the CLI's own auth and guard flags on top.
 */
export function pickSafeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(base)) {
    if (CLI_ENV_ALLOW.has(key) || key.startsWith('LC_')) env[key] = base[key];
  }
  return env;
}
