import { defaultEffort } from '../../lanes/model-catalog.ts';
import type { DashboardDeps, InstallStatus, Snapshot } from '../types.ts';
import type { RepoSettings } from '../../tenant/store.ts';
import type { ModelInfo, ModelList } from '../../adapters/providers/models.ts';
import { laneEfforts, laneStaticModels } from '../../lanes/index.ts';
import { escapeAttr, escapeHtml, money } from '../format.ts';
import { flash, hint, icon } from '../components.ts';
import { inheritLabel, modelDefaultsForm, withSaved } from './model-defaults.ts';

/**
 * Everything a repository overrides, named, newest-relevant first.
 *
 * The row's subtitle and its pill are the same fact stated twice, and they used
 * to be worked out twice: the pill counted `env` and `modelTier`, which the
 * subtitle never printed, while the subtitle printed `lane` and `autoBuild`,
 * which the pill never counted. So a repo could read "inherits defaults" on one
 * line and carry a Custom pill on the next, each of them right about half of
 * the settings. Both now come from this list, so a repo with an override always
 * says which, and only a repo with none says it inherits.
 *
 * Settings stored for the lane the repo is NOT on are named too, prefixed with
 * that lane. They change nothing today, but they are overrides: leaving them
 * unsaid is exactly how the row came to contradict itself.
 */
function repoOverrides(s: RepoSettings, accountLane: 'claude' | 'codex'): string[] {
  const out: string[] = [];
  const lane = s.lane ?? accountLane;
  const short = (m: string): string => m.replace('claude-', '');
  if (s.lane) out.push(s.lane);
  // The model this repo will actually run leads, so the row never advertises
  // one the lane would reject.
  const onLane = lane === 'codex' ? s.codexModel : s.model;
  const offLane = lane === 'codex' ? s.model : s.codexModel;
  if (onLane) out.push(short(onLane));
  else if (lane !== 'codex' && s.modelTier) out.push(s.modelTier);
  if (offLane) out.push(`${lane === 'codex' ? 'claude' : 'codex'}:${short(offLane)}`);
  if (s.modelTier && (lane === 'codex' || onLane)) out.push(`tier:${s.modelTier}`);
  if (s.effort) out.push(`effort:${s.effort}`);
  if (s.trigger?.slugs?.length) out.push(`slugs:${s.trigger.slugs.join(' ')}`);
  else if (s.trigger) out.push('own-triggers');
  if (s.autoBuild !== undefined) out.push(s.autoBuild ? 'auto-build' : 'approve-first');
  if (s.credential) out.push('repo-token');
  if (s.fly) out.push('own-fly');
  if (s.env) out.push('own-env');
  return out;
}

export function viewRepos(
  deps: DashboardDeps,
  login: string,
  url: URL,
  snap: Snapshot,
  inst: InstallStatus,
  claude: ModelList,
  liveCodexModels: ModelInfo[] = [],
): string {
  const overrides = deps.tenant.listRepoSettingsForAccount(login);
  const names = new Set<string>();
  for (const n of inst.repos ?? []) names.add(n);
  for (const o of overrides) names.add(o.repo);
  const list = [...names];
  const privateSet = new Set((inst.privateRepos ?? []).map((n) => n.toLowerCase()));
  const acct = deps.tenant.getAccount(login);
  const curModel = deps.tenant.getAccountModel(login) ?? '';
  const accountLane = acct?.defaultLane === 'codex' ? 'codex' : 'claude';
  const acctCodexModel = acct?.codexModel ?? '';
  const acctCodexEffort = acct?.codexEffort ?? defaultEffort();
  // A repo cannot be pointed at a lane the account has not connected.
  const repoLanes = deps.laneStatus(login);
  // The curated codex list plus whatever the account's own key can see, the
  // same catalog Connections builds, so the two pages offer the same models.
  const codexChoices = [...laneStaticModels('codex')];
  for (const m of liveCodexModels) if (!codexChoices.some((c) => c.id === m.id)) codexChoices.push(m);
  const optsFrom = (choices: ModelInfo[]) => (selected: string, blank: string) =>
    `<option value=""${selected ? '' : ' selected'}>${escapeHtml(blank)}</option>` +
    choices
      .map((m) => `<option value="${escapeAttr(m.id)}"${selected === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`)
      .join('');

  // Per-repository totals the store already grouped, keyed for lookup: the row
  // stats used to be recomputed by scanning the account's whole run list once
  // per repository, which was quadratic in a busy account's history. These are
  // a TRAILING 30 DAYS, not all time, which is why each row says so: a repo
  // whose only run is older reads "no runs in the last 30 days", never "no runs
  // yet", which would be a lie.
  const repoUsage = new Map(snap.usage.byRepo.map((r) => [r.repo.toLowerCase(), r]));
  const settingsMap: Record<
    string,
    { model: string; codexModel: string; slugs: string; autoBuild: string; env: string; lane: string; effort: string; enabled: boolean }
  > = {};
  const counts = { all: 0, custom: 0, default: 0, off: 0 };
  let enabledN = 0;
  let customN = 0;
  const rows = list
    .map((name) => {
      const s = deps.tenant.getRepoSettings(name);
      const rr = repoUsage.get(name.toLowerCase()) ?? { repo: name, runs: 0, prs: 0, costCents: 0 };
      const prs = rr.prs;
      const spend = rr.costCents;
      // The pill and the subtitle from one list, so they cannot contradict.
      const tags = repoOverrides(s, accountLane);
      const custom = tags.length > 0;
      const enabled = s.enabled !== false;
      settingsMap[name] = {
        model: s.model ?? '',
        slugs: (s.trigger?.slugs ?? []).join('\n'),
        autoBuild: s.autoBuild === undefined ? '' : s.autoBuild ? 'on' : 'off',
        env: s.env
          ? Object.entries(s.env)
              .map(([k, v]) => `${k}=${v}`)
              .join('\n')
          : '',
        codexModel: s.codexModel ?? '',
        lane: s.lane ?? '',
        effort: s.effort ?? '',
        enabled,
      };
      const subtitle = custom ? tags : ['inherits defaults'];
      const cat = !enabled ? 'off' : custom ? 'custom' : 'default';
      counts.all += 1;
      counts[cat] += 1;
      if (enabled) enabledN += 1;
      if (custom) customN += 1;
      const pillCls = enabled ? (custom ? 'ok' : 'dim') : 'bad';
      const pillTxt = enabled ? (custom ? 'Custom' : 'Default') : 'Off';
      const stat = rr.runs
        ? `30d: ${rr.runs} run${rr.runs === 1 ? '' : 's'} · ${prs} PR${prs === 1 ? '' : 's'} · ${money(spend)}`
        : 'no runs in the last 30 days';
      return `<div class="repolistrow${enabled ? '' : ' off'}" data-name="${escapeAttr(name.toLowerCase())}" data-repo="${escapeAttr(name)}" data-custom="${custom ? '1' : '0'}" data-cat="${cat}">
      <input type="checkbox" class="repocheck" aria-label="Select ${escapeAttr(name)}">
      <span class="repoico">${icon('book', 17)}</span>
      <div class="nmcol">
        <div class="row-c gap8"><span class="repo-name">${escapeHtml(name)}</span>${privateSet.has(name.toLowerCase()) ? '<span class="pill dim">Private</span>' : ''}</div>
        <div class="rltags">${subtitle.map((t) => escapeHtml(t)).join(' · ')}</div>
      </div>
      <span class="rlactions">
        <span class="pill ${pillCls} rlpill"><span class="dot"></span>${pillTxt}</span>
        <span class="rlstat">${stat}</span>
        <span class="links">
          <button type="button" class="linkbtn rtoggle" data-enabled="${enabled ? 'true' : 'false'}">${enabled ? 'Disable' : 'Enable'}</button>
          <button type="button" class="linkbtn rconfigure">Configure</button>
        </span>
      </span>
    </div>`;
    })
    .join('');

  // One modal serves every row, so its two catalogs have to name every model
  // any row has saved. Without this a repo pinned to a model the catalog no
  // longer lists opened on a blank select, and saving would silently drop the
  // override. Connections has always done this for the account default; the
  // modal did not.
  const saved = Object.values(settingsMap);
  const modelOpts = optsFrom(withSaved(claude.models, ...saved.map((v) => v.model)));
  // The codex lane has its own catalog, so a repo pinned to codex is offered
  // codex models and never a Claude id it would choke on.
  const codexModelOpts = optsFrom(
    withSaved(
      codexChoices.filter((m) => m.id),
      ...saved.map((v) => v.codexModel),
    ),
  );

  const privateN = list.filter((n) => privateSet.has(n.toLowerCase())).length;
  const spend30 = snap.usage.costCents;

  const chip = (id: string, label: string, n: number) =>
    `<button type="button" class="chip repocat${id === 'all' ? ' on' : ''}" data-cat="${id}">${label} <span class="mono faint">${n}</span></button>`;
  const toolbar = `<div class="repotools">
    <div class="row-c gap10" style="flex-wrap:wrap">
      <input id="reposearch" class="repofilter" placeholder="Filter ${list.length} ${list.length === 1 ? 'repository' : 'repositories'}&hellip;" autocomplete="off">
      <button id="selectall" class="btn btns sm" type="button">Select page</button>
      <button id="addrepo" class="btn btnp sm" type="button">${icon('plus', 15)}Add repository</button>
    </div>
    <div class="chips">${chip('all', 'All', counts.all)}${chip('custom', 'Custom', counts.custom)}${chip('default', 'Default', counts.default)}${chip('off', 'Off', counts.off)}</div>
  </div>`;

  const pager = `<div class="repopager" id="repopager">
    <span class="pgrange" id="pgrange"></span>
    <span class="perlabel">Per page</span>
    <span class="seg sm n3" role="group" aria-label="Rows per page">
      <input type="radio" name="perpage" id="pp25" value="25" checked><label for="pp25">25</label>
      <input type="radio" name="perpage" id="pp50" value="50"><label for="pp50">50</label>
      <input type="radio" name="perpage" id="pp100" value="100"><label for="pp100">100</label>
      <span class="ind"></span>
    </span>
    <button type="button" class="btn btns sm" id="pgprev">&larr; Prev</button>
    <button type="button" class="btn btns sm" id="pgnext">Next &rarr;</button>
  </div>`;

  const listCard = list.length
    ? `<div class="card p0">${toolbar}<div id="repolist" class="repolist">${rows}</div><div class="empty" id="repoempty" hidden><div class="t">No repository matches</div><div class="b">Clear the filter or search, or install the GitHub App on more repositories.</div></div>${pager}</div>`
    : `<div class="card"><div class="row-c gap12" style="align-items:flex-start"><div class="ico">${icon('github', 21)}</div><div class="grow min0"><div class="cardtitle">No repositories yet</div><p class="dim sm mt3">${escapeHtml(inst.detail || 'Install the quellbot App on your repositories to see them here.')}</p></div><a class="btn btnp sm" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">${icon('github', 15)}Install on GitHub</a></div></div>`;

  const bulkbar = `<div class="bulkbar" id="bulkbar" hidden><span id="bulkcount">0 selected</span><div class="ml-a row-c gap10"><button class="btn btns sm" id="bulkenable" type="button">Enable</button><button class="btn btns sm" id="bulkdisable" type="button">Disable</button><button class="linkbtn" id="bulkclear" type="button">Clear</button></div></div>`;

  // Lane first, then the catalog that belongs to it. This card used to offer a
  // Claude picker whatever the lane was, under a line explaining that on a
  // codex account the model that actually runs is edited somewhere else: the
  // card let you set a model that would never be used. Same form, same
  // endpoint and same four fields as the one on Connections, so the two pages
  // cannot disagree about the account's defaults.
  const modelCard = `<div class="card">
    <div class="cardhead"><span class="cardtitle">Default model ${hint('Every repository inherits this lane and its model unless it carries its own override. The Claude list is loaded from Anthropic with your own credential, so new models show up on their own.')}</span></div>
    ${modelDefaultsForm({
      idPrefix: 'acct',
      lane: accountLane,
      lanes: repoLanes,
      claudeModel: curModel,
      claude,
      codexModel: acctCodexModel,
      codexChoices: codexChoices,
      codexEffort: acctCodexEffort,
      to: '/app/repositories',
      submitLabel: 'Save defaults',
    })}
    <p class="hint">These are your account defaults. The same settings appear on <a href="/app/connections">Connections</a>.</p>
  </div>`;

  const glanceCard = `<div class="card">
    <div class="cardhead"><span class="cardtitle">At a glance</span></div>
    <div class="kv"><span>Repositories</span><span>${list.length}</span></div>
    <div class="kv"><span>Enabled</span><span>${enabledN}</span></div>
    <div class="kv"><span>Custom overrides</span><span>${customN}</span></div>
    <div class="kv"><span>Private</span><span>${privateN}</span></div>
    <div class="kv"><span>Spend &middot; 30d</span><span>${money(spend30)}</span></div>
  </div>`;

  const modal = `<div class="modal-backdrop" id="repomodal" hidden>
    <div class="modal">
      <div class="modal-head"><span id="modaltitle">Configure repository</span><button type="button" class="linkbtn" id="modalclose" aria-label="Close">${icon('x', 17)}</button></div>
      <p class="modal-lead">Override the lane, model or trigger words for one repository. Blank fields inherit your account defaults.</p>
      <form id="repoform">
        <div class="col" style="gap:14px">
          <div class="field"><label for="f_repo">Repository</label><input name="repo" id="f_repo" placeholder="northwind/api" class="mono" required></div>
          <div class="field"><label for="f_lane">Lane</label><select name="lane" id="f_lane"><option value="">Inherit account default</option><option value="claude"${repoLanes.claude ? '' : ' disabled'}>Claude${repoLanes.claude ? '' : ' - not connected'}</option><option value="codex"${repoLanes.codex ? '' : ' disabled'}>Codex${repoLanes.codex ? '' : ' - not connected'}</option></select><div class="hint">Pick the lane first, the model list below follows it. A repo can only use a lane you have connected.</div></div>
          <div class="row2">
            <div class="field" id="fw_model"><label for="f_model">Model (Claude catalog)</label><select name="model" id="f_model">${modelOpts('', inheritLabel('claude', curModel, claude.models))}</select><div class="hint">A <code>run.modelTier</code> in the repository's <code>quellbot.yml</code> wins for its plans and builds.</div></div>
            <div class="field" id="fw_codexmodel" hidden><label for="f_codexmodel">Model (Codex catalog)</label><select name="codexModel" id="f_codexmodel">${codexModelOpts('', inheritLabel('codex', acctCodexModel, codexChoices))}</select></div>
          </div>
          <div class="row2">
            <div class="field"><label for="f_slugs">Opening slugs</label><textarea name="triggerSlugs" id="f_slugs" rows="3" placeholder="one per line" class="mono"></textarea><div class="hint">Blank inherits your account slugs.</div></div>
            <div class="field"><label for="f_autobuild">Auto-build</label><select name="autoBuild" id="f_autobuild"><option value="">Inherit account default</option><option value="on">Yes, build after planning</option><option value="off">No, wait for /build</option></select></div>
          </div>
        </div>
        <div class="sectlabel mt18">Advanced</div>
        <div class="row2">
          <div class="field"><label for="f_env">Extra run env</label><textarea name="env" id="f_env" rows="3" placeholder="NODE_ENV=test" class="mono"></textarea><div class="hint">KEY=value, one per line.</div></div>
          <div class="field" id="fw_effort" hidden><label for="f_effort">Codex effort</label><select name="effort" id="f_effort"><option value="">Inherit</option>${laneEfforts(
            'codex',
          )
            .map((e) => `<option value="${e}">${e}</option>`)
            .join('')}</select></div>
        </div>
        <p class="testline bad mt18" id="modalerr" role="alert" hidden></p>
        <div class="formactions mt22"><button class="btn btnp sm" type="submit" id="modalsave">Save</button><button type="button" class="btn btng sm" id="modalcancel">Cancel</button></div>
      </form>
    </div>
  </div>`;
  // The rows' saved settings, for the modal to fill itself from. A data block,
  // not a script: `<` is escaped so a value can never close the tag.
  const reposData = `<script type="application/json" id="qb-repos">${JSON.stringify({ accountLane, settings: settingsMap }).split('<').join('\\u003c')}</script>`;

  return `
  ${flash(url)}
  <div class="repogrid">
    <div class="repomain">
      ${listCard}
      ${list.length ? bulkbar : ''}
      <p class="footnote">quellbot only ever sees the repositories you pick. Anything left blank here inherits your account defaults.</p>
    </div>
    <div class="col">
      ${modelCard}
      ${glanceCard}
    </div>
  </div>
  ${modal}
  ${reposData}`;
}
