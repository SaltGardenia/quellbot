import type { RunDetail } from '../types.ts';
import { dur, escapeAttr, escapeHtml, money, rel, safeHref, usd } from '../format.ts';
import { hint, icon, isLive, pill, statusMeta, statusTone } from '../components.ts';

/** The detail page for a review, CI triage or reply: what it was, and where it lives. */
function viewActivityDetail(r: RunDetail): string {
  const label = ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply' } as Record<string, string>)[r.kind ?? ''] ?? 'Activity';
  const blurb =
    (
      {
        review: 'quellbot reviewed this pull request and posted its findings on GitHub.',
        ci_triage: 'quellbot read the failed run and posted the likely root cause on GitHub.',
        reply: 'quellbot answered a mention on this thread.',
      } as Record<string, string>
    )[r.kind ?? ''] ?? '';
  const ref = r.prNumber ? `${escapeHtml(r.repo)}#${r.prNumber}` : escapeHtml(r.repo);
  const link = safeHref(r.url);
  const fact = (k: string, v: string) => `<div class="frow"><span class="t">${k}</span><span class="a mono">${v}</span></div>`;
  return `<a href="/app/runs" class="backlink mb16"><span class="arr">&larr;</span>All runs</a>
  <div class="runhead">
    <div class="runpills">${pill(r.status)}<span class="kindtag mono">${label.toUpperCase()}</span></div>
    <h1 class="runtitle">${escapeHtml(r.title || label)}</h1>
    <div class="runmeta mono">${ref} &middot; ${rel(r.createdAt)}</div>
  </div>
  <div class="cards2">
    <div class="card">
      <div class="cardhead"><span class="cardtitle">What happened</span></div>
      <p class="dim sm" style="margin:0 0 12px">${blurb}</p>
      ${
        link
          ? `<a class="btn btns sm" href="${escapeAttr(link)}" target="_blank" rel="noopener">Open on GitHub${icon('external-link', 14)}</a>`
          : `<p class="faint sm" style="margin:0">No link was recorded for this one.</p>`
      }
    </div>
    <div class="card">
      <div class="cardhead"><span class="cardtitle">Cost</span></div>
      <div class="bignum">${money(r.costCents)}<span class="dim sm" style="font-size:13px;font-weight:400"> this one</span></div>
      ${fact('Model', escapeHtml(r.model))}
      ${fact('Prompt', escapeHtml(r.prompt || 'not recorded'))}
      ${fact('Repository', escapeHtml(r.repo))}
      ${fact('When', escapeHtml(new Date(r.createdAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'))}
    </div>
  </div>
  <p class="faint sm mt12">Reviews, CI triage and replies run against the diff and the logs. They never clone your repository into a sandbox and never push a branch, so there is no pipeline or policy gate to show.</p>`;
}

export function viewRunDetail(r: RunDetail): string {
  // A review, CI triage or reply has no pipeline: nothing was cloned, no diff
  // was gated, no branch was pushed. Rendering the fix layout for one showed a
  // page of empty cards, so these get their own, and the page resolves for
  // every id in the feed rather than only the ones that opened a pull request.
  if (r.kind && r.kind !== 'hotfix') return viewActivityDetail(r);
  const events = r.events.slice(-40);
  const report = (r.report ?? {}) as { changedFiles?: unknown; summary?: unknown };
  const files = Array.isArray(report.changedFiles) ? report.changedFiles.filter((f): f is string => typeof f === 'string') : [];
  const summary = typeof report.summary === 'string' ? report.summary : '';
  const pv = (r.policyVerdict ?? {}) as { pass?: boolean; allowed?: boolean; reasons?: unknown[] };
  const gateOk = pv.pass ?? pv.allowed ?? (r.status === 'pr_opened' || r.status === 'publishing' ? true : undefined);
  const gatePill =
    gateOk === undefined
      ? '<span class="pill dim">Pending</span>'
      : gateOk
        ? '<span class="pill ok">Passed</span>'
        : '<span class="pill bad">Blocked</span>';
  const kind =
    ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply', hotfix: 'Hotfix' } as Record<string, string>)[r.kind ?? ''] ?? 'Fix';
  const when = r.finishedAt ? `finished in ${dur(r.createdAt, r.finishedAt)}` : `alive ${dur(r.createdAt, null)}`;
  const logline = (t: string, kindCls: string, k: string, rest: string) =>
    `<div class="logline"><span class="faint">${t}</span>  <span class="${kindCls}">${escapeHtml(k.padEnd(14))}</span>${rest}</div>`;
  const log = events.length
    ? events
        .map((e) => {
          const d = e.detail as { from?: string; to?: string; message?: string };
          const t = new Date(e.ts).toISOString().slice(11, 19);
          if (e.kind === 'state_change' && d.to)
            return logline(
              t,
              d.to === 'pr_opened' ? 'ok' : statusTone(d.to) === 'bad' ? 'bad' : 'ink',
              statusMeta(d.to).label.toLowerCase(),
              d.from ? `<span class="faint">from ${escapeHtml(d.from)}</span>` : '',
            );
          return logline(t, 'ink', e.kind, d.message ? escapeHtml(String(d.message)) : '');
        })
        .join('')
    : '<div class="logline faint">No events recorded yet. Agent output stays inside the sandbox; only what it writes in the PR reaches you.</div>';
  // The run record does not carry what started it, so the trigger chip names
  // the issue it came from rather than guessing between slug, /build and mention.
  const issueUrl = r.issue ? `https://github.com/${r.repo}/issues/${r.issue}` : '';
  // A run stays in the feed after its pull request is merged or closed - it is
  // history either way - so the Result chip says which, rather than always
  // reading as though the PR were still waiting on someone.
  const prOutcome = r.prState === 'merged' ? 'merged' : r.prState === 'closed' ? 'closed' : 'pull request';
  const resultKind = r.prNumber ? prOutcome : r.status === 'no_fix' ? 'no-fix comment' : 'comment';
  const resultUrl = r.prNumber ? `https://github.com/${r.repo}/pull/${r.prNumber}` : safeHref(r.url);
  const resultLabel = r.prNumber ? `${r.repo} PR #${r.prNumber}` : resultUrl ? `${r.repo} ${resultKind}` : '';
  return `
  <a href="/app/runs" class="backlink mb16"><span class="arr">←</span>All runs</a>
  <div class="row-c gap12 mb6">${pill(r.status)}<span class="kick accent">${kind}</span><span class="runid">${escapeHtml(r.id.slice(0, 14))}</span></div>
  <h2 class="detail-title">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</h2>
  <div class="detailsub">${escapeHtml(r.repo)}${r.issue ? '#' + r.issue : ''} · started ${rel(r.createdAt)} · ${when} · ${escapeHtml(r.model.replace('claude-', ''))}</div>
  <div class="refchips">
    ${refChip('Triggered by', r.issue ? 'issue' : 'webhook', r.issue ? `${r.repo}#${r.issue}` : r.repo, issueUrl)}
    ${resultLabel ? refChip('Result', resultKind, resultLabel, resultUrl) : refChip('Result', 'pending', 'Nothing published yet', '')}
  </div>
  <div class="detailgrid">
    <div class="detailcol">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Pipeline</span></div>
        ${pipeline(r.status)}
      </div>
      <div class="card fill">
        <div class="cardhead"><span class="cardtitle">Run timeline</span><span class="mono xs faint">what left the sandbox, nothing else</span></div>
        <pre class="log">${log}</pre>
      </div>
      ${summary ? `<div class="card"><div class="cardhead"><span class="cardtitle">What quellbot wrote in the PR</span></div><div class="dim sm lh">${escapeHtml(summary)}</div></div>` : ''}
    </div>
    <div class="detailcol">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Cost</span></div>
        <div class="row-c gap8" style="align-items:baseline;margin-bottom:12px"><span class="statnum">${money(r.costCents)}</span><span class="dim" style="font-size:13px">${r.subsidized ? 'subscription' : 'this run'}</span></div>
        <div class="kv"><span>Model</span><span>${escapeHtml(r.model.replace('claude-', ''))}</span></div>
        <div class="kv"><span>Lane</span><span>${escapeHtml(laneOfModel(r.model))}</span></div>
        <div class="kv"><span>Prompt</span><span>${escapeHtml(r.prompt || 'not recorded')}</span></div>
        <div class="kv"><span>Branch</span><span>${escapeHtml(r.branchName || '-')}</span></div>
        <div class="kv"><span>Base</span><span>${escapeHtml(r.baseBranch || '-')}</span></div>
        ${r.infraUsd ? `<div class="kv"><span>Fly infra</span><span>${usd(r.infraUsd)} <span class="faint">est</span></span></div>` : ''}
      </div>
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Policy gate ${hint('Deterministic checks on the diff before any branch moves, not model judgement. A blocked change never reaches a branch or a pull request.')}</span>${gatePill}</div>
        <p class="dim mb12" style="margin:0;font-size:13px;line-height:1.55">Deterministic checks, run before any branch moves.</p>
        ${
          (pv.reasons ?? []).length
            ? (pv.reasons ?? [])
                .slice(0, 6)
                .map((x) => {
                  const [rule, where] = policyReasonText(x);
                  return checkRow(rule, where, 'bad');
                })
                .join('')
            : gateOk
              ? checkRow('No default-branch, workflow, or hard-denied path edits', 'passed', 'ok') +
                checkRow('Diff within the configured limits', 'passed', 'ok')
              : checkRow('Runs once the agent returns a diff', 'pending', 'dim')
        }
      </div>
      ${files.length ? `<div class="card fill"><div class="cardhead"><span class="cardtitle">Changed files</span><span class="mono xs faint">${files.length}</span></div><div class="filelist">${files.map((f) => `<span>${escapeHtml(f)}</span>`).join('')}</div></div>` : ''}
    </div>
  </div>`;
}

/** The six visible states of a run, as a vertical pipeline. */
const PIPE_STEPS: Array<[string, string]> = [
  ['Triggered', 'Issue matched a trigger word'],
  ['Workspace staged', 'Cloned with a short-lived, read-only token'],
  ['Agent working', 'The lane CLI in an isolated sandbox'],
  ['Policy gate', 'Deterministic checks on the diff'],
  ['Branch pushed', 'Pushed to your repo for you; the machine never gets push access'],
  ['Pull request opened', 'For your review. quellbot never merges'],
];
/** Which pipeline step a live status is sitting in. */
const PIPE_AT: Record<string, number> = { queued: 1, preparing: 1, running: 2, policy_check: 3, publishing: 4 };

function pipeline(status: string): string {
  const live = isLive(status);
  const bad = statusTone(status) === 'bad';
  let at = PIPE_AT[status];
  // A terminal run stops where it died: the gate for a policy block, the agent
  // for anything that crashed or ran out of budget, and nowhere for a clean run.
  if (at === undefined) at = status === 'policy_blocked' ? 3 : bad ? 2 : status === 'no_fix' ? 3 : PIPE_STEPS.length;
  const glyph: Record<string, string> = { ok: '✓', active: '•', bad: '✕', pending: '' };
  return `<div class="pipe">${PIPE_STEPS.map(([title, detail], i) => {
    const state = i < at ? 'ok' : i === at ? (live ? 'active' : bad ? 'bad' : 'pending') : 'pending';
    const stem = i === PIPE_STEPS.length - 1 ? '' : '<span class="pipe-stem"></span>';
    return `<div class="pipe-s ${state}"><div class="pipe-rail"><span class="pipe-n">${glyph[state]}</span>${stem}</div><div class="pipe-b"><div class="pipe-t">${title}</div><div class="pipe-d">${detail}</div></div></div>`;
  }).join('')}</div>`;
}

/** A labelled reference out to GitHub; without a URL it reads as a dashed placeholder. */
function refChip(kicker: string, sub: string, label: string, url: string): string {
  const inner = `<span class="k">${escapeHtml(kicker)} · ${escapeHtml(sub)}</span><span class="v">${escapeHtml(label)}${url ? icon('external-link', 12) : ''}</span>`;
  return url
    ? `<a class="refchip" href="${escapeAttr(url)}" target="_blank" rel="noopener">${inner}</a>`
    : `<span class="refchip">${inner}</span>`;
}

/** Which lane a model id belongs to, for the run detail Lane row. */
function laneOfModel(model: string): string {
  return model.startsWith('claude') ? 'claude' : 'codex';
}
/** What each policy rule means, in the words of the policy gate docs. */
const POLICY_RULES: Record<string, string> = {
  protected_path: 'Protected path',
  denied_path: 'Path denied by paths.deny',
  outside_allowlist: 'Path outside paths.allow',
  symlink: 'Adds a symlink',
  submodule: 'Adds a submodule',
  max_files: 'Too many changed files',
  max_lines: 'Too many changed lines',
  binary_size: 'Binary file too large',
  secret_detected: 'Looks like a secret',
};

/**
 * One stored policy reason as a rule and where it fired. The gate stores
 * `{ rule, path }` objects, plus a limit for the size rules, so the reason is
 * read field by field rather than printed whole: the row says which rule and
 * which file, the two things an owner needs to narrow the issue.
 */
function policyReasonText(reason: unknown): [string, string] {
  if (typeof reason === 'string') return [reason, ''];
  if (!reason || typeof reason !== 'object') return ['Policy rule', ''];
  const o = reason as { rule?: unknown; path?: unknown; line?: unknown; limit?: unknown; actual?: unknown };
  const rule = typeof o.rule === 'string' ? (POLICY_RULES[o.rule] ?? o.rule) : 'Policy rule';
  const path = typeof o.path === 'string' ? o.path : '';
  const where = path && typeof o.line === 'number' ? `${path}:${o.line}` : path;
  const size = typeof o.actual === 'number' && typeof o.limit === 'number' ? `${o.actual} of ${o.limit} allowed` : '';
  return [rule, [where, size].filter(Boolean).join(', ')];
}

function checkRow(name: string, val: string, tone: string): string {
  const glyph = tone === 'ok' ? '✓' : tone === 'bad' ? '✕' : tone === 'accent' ? '•' : '–';
  return `<div class="checkrow"><span class="checkg ${tone}">${glyph}</span><span class="lbl">${escapeHtml(name)}</span>${val ? `<span class="val">${escapeHtml(val)}</span>` : ''}</div>`;
}
