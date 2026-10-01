import type { Snapshot } from '../types.ts';
import { escapeHtml, money, monthLabel, usd } from '../format.ts';
import { emptyState, flash, hint, track } from '../components.ts';

/** One key/value line in the usage hero, with an optional explainer bubble. */
function usageRow(label: string, value: string, tip: string): string {
  return `<div class="usagerow"><span class="k">${label} ${hint(tip)}</span><span class="v">${value}</span></div>`;
}

export function viewUsage(snap: Snapshot, url: URL): string {
  const pct = snap.monthlyCapCents > 0 ? Math.min(100, Math.round((snap.spendCents / snap.monthlyCapCents) * 100)) : 0;
  const repos = snap.usage.byRepo.filter((r) => r.costCents > 0).slice(0, 6);
  const max = repos[0]?.costCents || 1;
  return `
  ${flash(url)}
  <div class="col">
    <div class="usagetop">
      <div class="card">
        <div class="kick">${snap.subsidized ? 'Usage this month' : 'Billed this month'}</div>
        <div class="row-c gap8" style="align-items:baseline;margin:12px 0 0"><span class="bignum-lg">${money(snap.subsidized ? snap.subsidizedCents : snap.spendCents)}</span><span class="dim" style="font-size:13px">${snap.subsidized ? 'subscription, not billed' : `of ${money(snap.monthlyCapCents)} cap`}</span></div>
        ${
          snap.subsidized
            ? `<div class="row-sb faint sm mt14"><span>${monthLabel()}</span><span>flat Claude subscription, no dollar cap</span></div>`
            : `<div style="margin:18px 0 9px">${track(pct, 'fill-accent', 'lg')}</div><div class="row-sb faint sm"><span>${monthLabel()}</span><span>${pct}% used</span></div>`
        }
        <div class="hair mt16 mb14"></div>
        <div class="col" style="gap:9px">
          ${usageRow(
            `Model ${snap.subsidized ? '(subscription)' : '(billed)'}`,
            money(snap.subsidized ? snap.subsidizedCents : snap.spendCents),
            'Everything that spends tokens counts toward the monthly cap: fixes, builds, reviews, replies and CI triage.',
          )}
          ${usageRow(
            'Fly infra (est)',
            usd(snap.infraUsd),
            "Estimated from machine seconds at Fly's list prices. Fly bills you directly, quellbot never marks it up.",
          )}
        </div>
      </div>
      <div class="card">
        <div class="cardhead"><span class="cardtitle">By repository</span></div>
        ${
          repos.length
            ? repos
                .map(
                  (r) =>
                    `<div class="mb15"><div class="row-sb sm mb7"><span class="mono">${escapeHtml(r.repo)}</span><span class="mono b">${money(r.costCents)}</span></div>${track(Math.round((r.costCents / max) * 100))}</div>`,
                )
                .join('')
            : emptyState('No spend yet', 'Costs appear here once runs complete.')
        }
      </div>
    </div>
    <div class="card">
      <div class="cardhead"><span class="cardtitle">Monthly cap</span></div>
      <div class="capsgrid">
        <div>
          <p class="dim" style="margin:0 0 14px;font-size:13px;line-height:1.6">The monthly cap covers every path that spends tokens: fixes, builds, reviews, CI triage and replies. Once you cross it, new work waits until the cap resets or you raise it. Blank the field to fall back to the deployment default.${snap.subsidized ? ' Your Claude subscription is a flat cost, so the monthly cap does not apply to it.' : ''}</p>
          ${snap.subsidized ? '' : `<div class="callout wide"><b>The monthly cap is a soft stop</b><span>It holds new work but cannot guarantee a hard dollar limit. For a real ceiling across <b>all</b> API spend, set a spend limit with your provider itself, <a href="https://console.anthropic.com/settings/limits" target="_blank" rel="noopener">Anthropic Console &rarr; Limits</a>, or <a href="https://platform.openai.com/settings/organization/limits" target="_blank" rel="noopener">OpenAI &rarr; Usage limits</a>.</span></div>`}
        </div>
        <form method="POST" action="/app/api/budget">
          <div class="field"><label for="cap-month">Monthly cap (USD)</label><input id="cap-month" name="monthlyCap" type="number" min="0" step="0.01" value="${(snap.monthlyCapCents / 100).toFixed(2)}" class="mono"><div class="hint">Soft stop, new work waits until it resets.</div></div>
          <div class="field mt14"><span class="fieldlabel">Max model calls / run</span><div class="roval">${snap.maxCalls}</div><div class="hint">A deployment safety limit, not a setting.</div></div>
          <div class="formactions mt16"><button class="btn btnp sm" type="submit">Save cap</button></div>
          <p class="faint" style="margin:12px 0 0;font-size:12.5px">You never size a ceiling for a single run. Every run is bounded by a deployment safety limit, and what each one actually cost is on its own card and run page.</p>
        </form>
      </div>
    </div>
  </div>`;
}
