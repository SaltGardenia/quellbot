/**
 * What a runner may reach on the network, decided per run.
 *
 * A runner holds the model credential and a read-only clone token while the
 * agent in it reads text anyone can write, so egress is deny-by-default. The
 * sandbox enforces it (`sandbox/init.sh` and `sandbox/egress-proxy.ts`: a
 * firewall that lets only an allowlisting proxy out); this module decides the
 * allowlist the control plane sends it:
 *
 * - the model provider of the run's lane and credential,
 * - the control plane's own callback address (task, result, writeback),
 * - github.com, only while the sandbox clones, before the agent starts,
 * - for a build, the deployment's package registries
 *   (`SANDBOX_EGRESS_REGISTRIES`), so it can install what its tests need.
 *   While the repository's own setup commands run (after the clone, before
 *   the agent) the registries are all it can reach.
 *
 * Plan, review, CI triage and reply runs never run commands, so they get no
 * registry. Everything else is refused, DNS included.
 */
import type { LaneId } from '../../lanes/index.ts';

export type EgressMode = 'locked' | 'open';

export interface EgressSettings {
  /** SANDBOX_EGRESS: `locked` (the default) or `open`. */
  mode: EgressMode;
  /** SANDBOX_EGRESS_REGISTRIES, as allowlist entries. Empty: builds reach no registry. */
  registries: string[];
}

/**
 * The registries `SANDBOX_EGRESS_REGISTRIES` can name. Each is what that
 * ecosystem's own client downloads from by default.
 */
export const REGISTRY_PRESETS: Readonly<Record<string, readonly string[]>> = {
  npm: ['registry.npmjs.org', 'registry.yarnpkg.com'],
  pypi: ['pypi.org', 'files.pythonhosted.org'],
  crates: ['crates.io', 'index.crates.io', 'static.crates.io'],
  go: ['proxy.golang.org', 'sum.golang.org'],
};

export const DEFAULT_REGISTRIES = 'npm,pypi,crates,go';

/** The deny-by-default posture, with the default registries. */
export const DEFAULT_EGRESS: EgressSettings = { mode: 'locked', registries: registryHosts(DEFAULT_REGISTRIES) };

/** The only host the clone needs: git over https to github.com. */
const CLONE_HOSTS = ['github.com'];

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Whether a value is a host the sandbox proxy accepts: a name, or `*.` and a
 * name with at least two labels, then an optional `:port`. The proxy parses
 * the same shape (and refuses to start on anything else); a test keeps the
 * two in step.
 */
export function isEgressHost(value: string): boolean {
  const m = /^(\*\.)?([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value.trim().toLowerCase());
  if (!m) return false;
  const port = m[3] === undefined ? 443 : Number(m[3]);
  const labels = m[2]!.split('.');
  return port >= 1 && port <= 65535 && labels.every((l) => LABEL.test(l)) && (!m[1] || labels.length >= 2);
}

/**
 * A registry host as SANDBOX_EGRESS_REGISTRIES takes one. A bare word with
 * neither a dot nor a port must be a preset name, so a mistyped one (`pip`)
 * is reported instead of being taken for a host.
 */
function isRegistryHost(v: string): boolean {
  return isEgressHost(v) && (v.includes('.') || v.includes(':'));
}

/** The entries of a SANDBOX_EGRESS_REGISTRIES value. Unknown names are dropped here; the setting's check reports them. */
export function registryHosts(raw: string): string[] {
  const out: string[] = [];
  for (const item of raw.split(',')) {
    const v = item.trim().toLowerCase();
    if (!v || v === 'none') continue;
    const preset = REGISTRY_PRESETS[v];
    if (preset) out.push(...preset);
    else if (isRegistryHost(v)) out.push(v);
  }
  return [...new Set(out)];
}

/** Why a SANDBOX_EGRESS_REGISTRIES value is wrong, or null. */
export function checkRegistries(raw: string): string | null {
  const items = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (items.includes('none') && items.length > 1) return 'must be none on its own, or a list without it';
  const bad = items.filter((v) => v !== 'none' && !REGISTRY_PRESETS[v] && !isRegistryHost(v));
  return bad.length
    ? `must be a comma-separated list of ${Object.keys(REGISTRY_PRESETS).join(', ')}, host names (host, *.domain, host:port) or none; ${bad.map((b) => JSON.stringify(b)).join(', ')} is not one`
    : null;
}

/**
 * The model provider hosts a run needs, checked against what the pinned CLIs
 * contact: Claude Code reaches only api.anthropic.com, with an API key or a
 * subscription token. Codex reaches api.openai.com with an API key, and
 * chatgpt.com (the model) and auth.openai.com (its token refresh) with a
 * ChatGPT sign-in.
 */
export function laneHosts(lane: LaneId, credKind: string): string[] {
  if (lane === 'codex') return credKind === 'chatgpt_token' ? ['chatgpt.com', 'auth.openai.com'] : ['api.openai.com'];
  return ['api.anthropic.com'];
}

/** The allowlist entry for the control plane's callback base URL: its host (an IPv6 address in brackets), and its port. */
export function callbackHost(base: string): string {
  const u = new URL(base);
  const port = u.port || (u.protocol === 'http:' ? '80' : '443');
  return `${u.hostname}:${port}`;
}

export interface EgressRun {
  lane: LaneId;
  credKind: string;
  callbackBase: string;
  /** The run clones the repository (a build or a plan). */
  clones: boolean;
  /** The run may install dependencies for its tests (a build). */
  installs: boolean;
}

/** The environment that tells the sandbox what it may reach. Set after any repository env, so it always wins. */
export function egressEnv(settings: EgressSettings, run: EgressRun): Record<string, string> {
  if (settings.mode === 'open') return { EGRESS: 'open' };
  const allow = [...laneHosts(run.lane, run.credKind), callbackHost(run.callbackBase), ...(run.installs ? settings.registries : [])];
  return {
    EGRESS: 'locked',
    EGRESS_ALLOW: [...new Set(allow)].join(','),
    EGRESS_CLONE_ALLOW: run.clones ? CLONE_HOSTS.join(',') : '',
    // A build's setup commands reach the registries and nothing else: not the
    // model provider, not the callbacks, not GitHub.
    EGRESS_SETUP_ALLOW: run.installs ? settings.registries.join(',') : '',
  };
}

/** One line for the boot log: what runners may reach. */
export function describeEgress(settings: EgressSettings): string {
  if (settings.mode === 'open') return 'runner egress: OPEN (SANDBOX_EGRESS=open), runners can reach any host';
  const registries = settings.registries.length ? settings.registries.join(', ') : 'none';
  return `runner egress: locked to the model provider, github.com while cloning, the callback URL, and for builds these registries: ${registries}`;
}
