/**
 * The account's model defaults form, shared by Repositories and Connections.
 */
import type { ModelInfo, ModelList, ModelListProblem } from '../../adapters/providers/models.ts';
import { laneEfforts } from '../../lanes/index.ts';
import { defaultModel, modelName } from '../../lanes/model-catalog.ts';
import { escapeAttr, escapeHtml } from '../format.ts';

/**
 * A catalog with the saved id appended when the live list no longer names it.
 *
 * Catalogs move: a model saved months ago can be retired, and a ChatGPT
 * subscription token cannot list the OpenAI catalog at all. Without this the
 * select falls back to its first option, which reads as though the account had
 * chosen that, and saving the form would quietly rewrite the setting.
 */
export function withSaved(choices: ModelInfo[], ...saved: string[]): ModelInfo[] {
  const out = [...choices];
  for (const id of saved) if (id && !out.some((m) => m.id === id)) out.push({ id, name: `${id} (saved)` });
  return out;
}

/** What an account with no model of its own runs on, for example "Platform default (Claude Opus 5.5)". */
export function platformDefaultLabel(live: ModelInfo[]): string {
  return `Platform default (${modelName('claude', defaultModel('claude'), live)})`;
}

/**
 * The Codex catalog for the account's own picker. Its blank choice reads "Codex
 * default (auto)", which is only true while the deployment names no Codex
 * model; when it does, a blank choice runs that one, so the label says so.
 */
export function codexAccountChoices(choices: ModelInfo[]): ModelInfo[] {
  const id = defaultModel('codex');
  return id ? choices.map((m) => (m.id ? m : { id: '', name: `Platform default (${modelName('codex', id, choices)})` })) : choices;
}

/** What a repository with no model of its own runs on: the account's choice, else the platform default. */
export function inheritLabel(lane: 'claude' | 'codex', accountModel: string, choices: ModelInfo[]): string {
  if (accountModel) return `Inherit account default (${modelName(lane, accountModel, choices)})`;
  if (lane === 'claude') return platformDefaultLabel(choices);
  return codexAccountChoices(choices).find((m) => !m.id)?.name ?? 'Inherit account default';
}

/**
 * Why the Claude list on the page is not the account's own live one, or '' when
 * it is. An account with no credential of its own is not told anything while
 * the deployment's list loads: that is the normal case, not a fault.
 */
export function modelListNote(list: ModelList): string {
  const why = (p: ModelListProblem, whose: string): string =>
    p.reason === 'rejected' ? `Anthropic rejected ${whose} Claude credential (${p.status})` : 'Anthropic could not be reached';
  const refused = list.account?.reason === 'rejected' ? list.account : undefined;
  if (list.source === 'account') return '';
  if (list.source === 'deployment') return refused ? `${why(refused, 'your')}, so this list comes from the server's credential.` : '';
  if (refused) return `${why(refused, 'your')}. This is the built-in list.`;
  // A refused credential is the one someone can fix, so it is named first.
  const p = list.deployment?.reason === 'rejected' ? list.deployment : (list.account ?? list.deployment);
  return p
    ? `${why(p, "the server's")}. This is the built-in list.`
    : 'This is the built-in list. Connect a Claude credential to load the live one.';
}

/**
 * The account's model defaults, as one lane-first form.
 *
 * A model only means anything on its own lane, so the lane is chosen first and
 * the catalog under it follows: Claude offers the Anthropic catalog, Codex its
 * own plus the reasoning effort that applies to nothing else. Before this, the
 * Repositories card offered a Claude picker whatever the lane was, so a codex
 * account could set a model that would never be used while the one that WOULD
 * be used was edited on another page.
 *
 * Rendered by both pages that show these defaults, from one definition posting
 * to one endpoint, so the two can never offer different answers to the same
 * question. The inactive lane's fields stay in the form rather than being
 * dropped: they still carry their saved values, so switching lane saves the new
 * lane's model without discarding the other's.
 */
export function modelDefaultsForm(o: {
  /** Field-id prefix, so two of these could share a page without colliding. */
  idPrefix: string;
  lane: 'claude' | 'codex';
  lanes: { claude: boolean; codex: boolean };
  claudeModel: string;
  claude: ModelList;
  codexModel: string;
  codexChoices: ModelInfo[];
  codexEffort: string;
  /** The page to come back to after saving. */
  to: string;
  submitLabel: string;
}): string {
  const p = o.idPrefix;
  // A lane with no credential cannot run, so it is not selectable. The one
  // already saved stays selectable so we never silently rewrite the config.
  const laneOpt = (v: 'claude' | 'codex', label: string): string =>
    `<option value="${v}"${o.lane === v ? ' selected' : ''}${o.lanes[v] || o.lane === v ? '' : ' disabled'}>${label}${o.lanes[v] ? '' : ' - not connected'}</option>`;
  const opts = (choices: ModelInfo[], selected: string): string =>
    choices
      .map((m) => `<option value="${escapeAttr(m.id)}"${selected === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`)
      .join('');
  // Each catalog keeps its own inherit option at the top: picking it means "no
  // account override", which is what a blank value has always meant.
  const claudeOpts = opts(
    withSaved([{ id: '', name: platformDefaultLabel(o.claude.models) }, ...o.claude.models], o.claudeModel),
    o.claudeModel,
  );
  const note = modelListNote(o.claude);
  const codexOpts = opts(withSaved(codexAccountChoices(o.codexChoices), o.codexModel), o.codexModel);
  const effortOpts = laneEfforts('codex')
    .map((e) => `<option value="${e}"${o.codexEffort === e ? ' selected' : ''}>${e}</option>`)
    .join('');
  const codex = o.lane === 'codex';
  const field = (id: string, label: string, control: string, on: boolean): string =>
    `<div class="field" id="${p}-${id}w"${on ? '' : ' hidden'}><label for="${p}-${id}">${label}</label>${control}</div>`;
  return `<form method="POST" action="/app/api/lane" id="${p}-form">
    <input type="hidden" name="to" value="${escapeAttr(o.to)}">
    <div class="col" style="gap:14px">
      <div class="field"><label for="${p}-lane">Default lane</label><select id="${p}-lane" name="defaultLane">${laneOpt('claude', 'Claude (Anthropic)')}${laneOpt('codex', 'Codex (OpenAI)')}</select><div class="hint">Pick the lane first, the model list below follows it. A lane you have not connected cannot be the default.</div></div>
      ${field('model', 'Model (Claude catalog)', `<select id="${p}-model" name="model">${claudeOpts}</select>${note ? `<div class="hint">${escapeHtml(note)}</div>` : ''}`, !codex)}
      ${field('codexmodel', 'Model (Codex catalog)', `<select id="${p}-codexmodel" name="codexModel">${codexOpts}</select>`, codex)}
      ${field('effort', 'Codex effort', `<select id="${p}-effort" name="codexEffort">${effortOpts}</select>`, codex)}
    </div>
    <div class="formactions mt16"><button class="btn btnp sm" type="submit">${o.submitLabel}</button></div>
  </form>`;
}
