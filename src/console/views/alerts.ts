import type { Alert } from '../../ports/index.ts';
import { escapeAttr, escapeHtml } from '../format.ts';
import { emptyState, flash } from '../components.ts';

export function viewAlerts(list: Alert[], url: URL): string {
  const meta: Record<string, [string, string]> = {
    credential_invalid: ['Token invalid', 'bad'],
    budget_cap_reached: ['Budget cap', 'warn'],
    rate_limited: ['Rate limited', 'warn'],
    run_failed: ['Run failed', 'dim'],
  };
  const row = (a: Alert): string => {
    const [label, tone] = meta[a.type] ?? ['Alert', 'dim'];
    const when = a.createdAt.toISOString().slice(0, 16).replace('T', ' ');
    const read = Boolean(a.readAt);
    const sub = [a.repo ? escapeHtml(a.repo) : '', `${when} UTC`].filter(Boolean).join(' · ');
    return `<div class="alertrow${read ? ' read' : ''}"><span class="pill ${tone}">${label}</span><div class="grow min0"><div class="t">${escapeHtml(a.message)}</div><div class="m">${sub}</div></div>${read ? '<span class="dim sm">dismissed</span>' : `<form method="POST" action="/app/api/alerts/dismiss" class="inl"><input type="hidden" name="id" value="${escapeAttr(a.id)}"><button class="btn btns sm" type="submit">Dismiss</button></form>`}</div>`;
  };
  const unread = list.some((a) => !a.readAt);
  return `${flash(url)}
  <div class="col">
    <div class="card">
      <div class="cardhead"><span class="cardtitle-lg">Alerts</span>${unread ? `<form method="POST" action="/app/api/alerts/dismiss-all"><button class="linkbtn" type="submit">Mark all read</button></form>` : ''}</div>
      <p class="dim mb14" style="margin:0 0 6px;font-size:13px">Health events for your account: dead tokens, budget caps, rate limits and failed runs. Only your account can see these.</p>
      ${list.length ? list.map(row).join('') : emptyState('No alerts', 'When a run stops or a cap is reached, it shows up here.')}
    </div>
  </div>`;
}
