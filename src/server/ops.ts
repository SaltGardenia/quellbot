/**
 * The ops control panel: a single self-contained HTML page (inline CSS + JS,
 * no build step) that polls a JSON state endpoint and renders live run history,
 * status, costs, config, and counters. Gated by OPS_TOKEN when set.
 */
import type { RunRecord } from '../ports/index.ts';

export interface OpsState {
  service: string;
  /** Release tag baked into the running image ('dev' outside a release build). */
  version?: string;
  config: {
    runnerBackend: string;
    modelTier: string;
    credentialKind: string;
    credentialConfigured: boolean;
    appId: string | null;
    perRunCapCents: number;
    monthlyCapCents: number;
    maxConcurrency: number;
    maxModelCallsPerRun: number;
  };
  counters: Record<string, number>;
  runs: {
    id: string;
    repo: string;
    issueNumber: number;
    status: RunRecord['status'];
    subPhase: string | null;
    model: string;
    costCents: number;
    prNumber: number | null;
    prUrl: string | null;
    createdAt: string;
    finishedAt: string | null;
    errorCode: string | null;
  }[];
}

/** The dashboard HTML. It fetches /ops/api/state and re-renders every 3s. */
export function opsPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>quellbot ops</title>
<style>
  :root{
    --bg:#0d1117; --panel:#161b22; --line:#26303c; --ink:#e6edf3; --dim:#8b98a6;
    --accent:#c6f232; --ok:#3fb950; --warn:#d29922; --bad:#f85149; --chip:#21262d;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
    font:14px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif}
  header{display:flex;align-items:center;gap:12px;padding:16px 24px;border-bottom:1px solid var(--line)}
  header .logo{font-weight:800;font-size:20px;letter-spacing:.02em}
  header .logo span{color:var(--accent)}
  header .status{margin-left:auto;font-size:12px;color:var(--dim)}
  main{max-width:1100px;margin:0 auto;padding:24px}
  h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim);margin:28px 0 12px}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
  .card .k{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim)}
  .card .v{font-size:18px;font-weight:700;margin-top:4px;word-break:break-word}
  .card .v.small{font-size:14px;font-weight:600}
  table{width:100%;border-collapse:collapse;background:var(--panel);
    border:1px solid var(--line);border-radius:10px;overflow:hidden}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim);
    text-align:left;padding:10px 14px;border-bottom:1px solid var(--line)}
  td{padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:middle}
  tr:last-child td{border-bottom:none}
  td .num{font-variant-numeric:tabular-nums}
  a{color:#58a6ff;text-decoration:none} a:hover{text-decoration:underline}
  .pill{display:inline-block;font-size:11px;font-weight:600;padding:2px 9px;border-radius:20px;border:1px solid}
  .pill.running,.pill.preparing,.pill.queued,.pill.policy_check,.pill.publishing{color:var(--warn);border-color:var(--warn)}
  .pill.pr_opened{color:var(--ok);border-color:var(--ok)}
  .pill.no_fix{color:var(--dim);border-color:var(--line)}
  .pill.policy_blocked,.pill.budget_exceeded,.pill.provider_error,.pill.error,.pill.refused,.pill.canceled,.pill.timeout{color:var(--bad);border-color:var(--bad)}
  .empty{color:var(--dim);padding:28px;text-align:center}
  code{background:var(--chip);padding:1px 6px;border-radius:5px;font-size:12px}
  .dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:6px}
  .dot.on{background:var(--ok)} .dot.off{background:var(--bad)}
</style>
</head>
<body>
<header>
  <div class="logo">quell<span>bot</span> · ops</div>
  <div class="status" id="status">connecting…</div>
</header>
<main>
  <h2>Deployment</h2>
  <div class="cards" id="config"></div>
  <h2>Counters</h2>
  <div class="cards" id="counters"></div>
  <h2>Runs</h2>
  <div id="runs"></div>
</main>
<script>
const cents = c => '$' + (c/100).toFixed(2);
const ago = iso => { if(!iso) return '-'; const s=(Date.now()-new Date(iso))/1000;
  if(s<60) return Math.round(s)+'s ago'; if(s<3600) return Math.round(s/60)+'m ago';
  return Math.round(s/3600)+'h ago'; };
function dur(a,b){ if(!a) return '-'; const e=(b?new Date(b):new Date())-new Date(a);
  return Math.max(0,Math.round(e/1000))+'s'; }
function card(k,v,small){ return '<div class="card"><div class="k">'+k+'</div><div class="v'+(small?' small':'')+'">'+v+'</div></div>'; }
async function tick(){
  try{
    const r = await fetch('/ops/api/state'+location.search);
    if(!r.ok){ document.getElementById('status').textContent = 'auth required ('+r.status+')'; return; }
    const s = await r.json();
    document.getElementById('status').textContent = 'live · ' + new Date().toLocaleTimeString();
    const c = s.config;
    document.getElementById('config').innerHTML =
      card('Runner', '<code>'+c.runnerBackend+'</code>', true) +
      card('Model tier', c.modelTier, true) +
      card('Credential', '<span class="dot '+(c.credentialConfigured?'on':'off')+'"></span>'+c.credentialKind, true) +
      card('GitHub App', c.appId ? ('#'+c.appId) : '-', true) +
      card('Per-run cap', cents(c.perRunCapCents), true) +
      card('Monthly cap', cents(c.monthlyCapCents), true) +
      card('Max calls/run', c.maxModelCallsPerRun, true);
    const ce = Object.entries(s.counters);
    document.getElementById('counters').innerHTML = ce.length
      ? ce.map(([k,v])=>card(k.replace(/_/g,' '), '<span class="num">'+v+'</span>')).join('')
      : '<div class="empty">No counters yet.</div>';
    document.getElementById('runs').innerHTML = s.runs.length ? (
      '<table><thead><tr><th>Status</th><th>Issue</th><th>Model</th><th>Cost</th><th>Duration</th><th>Result</th><th>When</th></tr></thead><tbody>' +
      s.runs.map(run => '<tr>' +
        '<td><span class="pill '+run.status+'">'+run.status.replace(/_/g,' ')+(run.subPhase?(' · '+run.subPhase):'')+'</span></td>' +
        '<td>'+run.repo+' <b>#'+run.issueNumber+'</b></td>' +
        '<td><code>'+run.model+'</code></td>' +
        '<td class="num">'+cents(run.costCents)+'</td>' +
        '<td class="num">'+dur(run.createdAt,run.finishedAt)+'</td>' +
        '<td>'+(run.prUrl?('<a href="'+run.prUrl+'" target="_blank">PR #'+run.prNumber+'</a>'):(run.errorCode?('<code>'+run.errorCode+'</code>'):'-'))+'</td>' +
        '<td>'+ago(run.createdAt)+'</td>' +
      '</tr>').join('') + '</tbody></table>'
    ) : '<div class="empty">No runs yet. Open a <code>fix:</code> issue on an installed repo.</div>';
  }catch(e){ document.getElementById('status').textContent = 'error: '+e.message; }
}
tick(); setInterval(tick, 3000);
</script>
</body>
</html>`;
}
