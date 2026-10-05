import type { DashboardDeps } from '../types.ts';
import { escapeAttr, escapeHtml } from '../format.ts';
import { banner } from '../components.ts';

/** One switch-first toggle row, optionally carrying a field under its description. */
function toggleRow(o: { name: string; on: boolean; label: string; desc: string; field?: string }): string {
  return `<div class="trow">
    <label class="toggle"><span class="sw"><input type="checkbox" name="${o.name}"${o.on ? ' checked' : ''}><span class="tracka"><span class="knoba"></span></span></span>
      <span class="min0"><span class="lbl">${o.label}</span><span class="desc">${o.desc}</span></span></label>
    ${o.field ? `<div class="trowfield">${o.field}</div>` : ''}
  </div>`;
}

export function viewTriggers(deps: DashboardDeps, login: string, url: URL): string {
  const t = deps.tenant.getAccountTriggers(login);
  const pr = deps.tenant.getPrReview(login);
  const ci = deps.tenant.getCiTriage(login);
  const saved = url.searchParams.get('saved') ? banner('ok', 'Saved. They apply from the next run.') : '';
  return `${saved}
  <div class="col">
    <div class="trigrid">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">What starts a run</span></div>
        <form method="POST" action="/app/api/triggers">
          ${toggleRow({
            name: 'slugOn',
            on: t.slugOn,
            label: 'Slug triggers on new issues',
            desc: 'A new issue whose title or body starts with one of your slugs below starts work. Off: nothing auto-starts, but <code>/build</code> still works.',
            field: `<div class="field"><label for="trig-slugs">Trigger slugs</label><textarea id="trig-slugs" name="slugs" rows="3" class="mono" placeholder="quell:">${escapeHtml(t.slugs.join('\n'))}</textarea><div class="hint">One per line. Anyone with write access can also comment <code>/build</code> on any issue.</div></div>`,
          })}
          ${toggleRow({
            name: 'autoBuild',
            on: t.autoBuild,
            label: 'Auto-build after planning',
            desc: 'Off: quellbot posts the plan and waits for a <code>/build</code> reply from someone with write access.',
          })}
          ${toggleRow({
            name: 'labelingOn',
            on: t.labelingOn,
            label: 'Triage labels on new issues',
            desc: 'Adds up to three labels from a fixed set (bug, enhancement, documentation, question, security, performance, needs-info). It only ever adds, and never closes an issue. A repository that sets <code>issues.labeling.enabled</code> in its <code>quellbot.yml</code> overrides this switch.',
          })}
          <div class="formactions mt20"><button class="btn btnp sm" type="submit">Save defaults</button></div>
        </form>
      </div>
      <div class="col">
        <div class="card">
          <div class="cardhead"><span class="cardtitle">Pull request review</span></div>
          <form method="POST" action="/app/api/prreview">
            ${toggleRow({
              name: 'on',
              on: pr.on,
              label: 'Review every new pull request',
              desc: 'An advisory review on every new pull request. Off: no automatic reviews, and <code>/review</code>, <code>/explain</code> and @-mentions go unanswered too. Only people with write access can ask, unless the repository sets <code>review.allowAnyCommenter</code> in its <code>quellbot.yml</code>. quellbot never reviews its own pull requests, and drafts stay quiet either way.',
              field: `<div class="field"><label for="pr-maxadds">Suggest splitting above</label><input id="pr-maxadds" class="mono" name="maxAdds" type="number" min="100" value="${escapeAttr(String(pr.maxAdds))}"><div class="hint">Pull requests with more added lines than this are still reviewed in full; the review adds a note suggesting a split.</div></div>`,
            })}
            <div class="formactions mt20"><button class="btn btnp sm" type="submit">Save</button></div>
          </form>
        </div>
        <div class="card">
          <div class="cardhead"><span class="cardtitle">CI failure triage</span></div>
          <form method="POST" action="/app/api/ci">
            ${toggleRow({
              name: 'on',
              on: ci.on,
              label: 'Explain failed CI runs',
              desc: 'Reads the failed jobs and log tail and posts the likely cause and a fix to try, on the pull request or the commit. Advisory only, and successful runs are ignored.',
            })}
            <div class="formactions mt20"><button class="btn btnp sm" type="submit">Save</button></div>
          </form>
        </div>
      </div>
    </div>
    <div class="card bd"><div class="dim sm">These are your account defaults. Any repository can override them under <b>Repositories &rarr; Configure</b>.</div></div>
  </div>`;
}
