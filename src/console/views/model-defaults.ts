/**
 * The account's model defaults form, shared by Repositories and Connections.
 */
import type { ModelInfo } from '../../adapters/providers/models.ts';
import { laneEfforts } from '../../lanes/index.ts';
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
  claudeChoices: ModelInfo[];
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
  const claudeOpts = opts(withSaved([{ id: '', name: 'Platform default' }, ...o.claudeChoices], o.claudeModel), o.claudeModel);
  const codexOpts = opts(withSaved(o.codexChoices, o.codexModel), o.codexModel);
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
      ${field('model', 'Model (Claude catalog)', `<select id="${p}-model" name="model">${claudeOpts}</select>`, !codex)}
      ${field('codexmodel', 'Model (Codex catalog)', `<select id="${p}-codexmodel" name="codexModel">${codexOpts}</select>`, codex)}
      ${field('effort', 'Codex effort', `<select id="${p}-effort" name="codexEffort">${effortOpts}</select>`, codex)}
    </div>
    <div class="formactions mt16"><button class="btn btnp sm" type="submit">${o.submitLabel}</button></div>
  </form>`;
}
