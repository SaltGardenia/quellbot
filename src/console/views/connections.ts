import { defaultEffort } from '../../lanes/model-catalog.ts';
import type { DashboardDeps } from '../types.ts';
import { builtinList, type ModelInfo } from '../../adapters/providers/models.ts';
import { rejectedCredentials } from '../credential-health.ts';
import { laneStaticModels } from '../../lanes/index.ts';
import { escapeAttr, escapeHtml } from '../format.ts';
import { flash, hint, icon } from '../components.ts';
import { modelDefaultsForm } from './model-defaults.ts';

/**
 * The connect command exactly as a user should paste it, escaped for HTML.
 *
 * It always names this instance with `--host`, taken from the server's own
 * PUBLIC_URL. The CLI has no default host, and a command without one would
 * either fail or be completed by hand with the wrong server, sending the
 * credential somewhere other than this deployment.
 */
export function connectCommand(publicUrl: string, target: 'claude' | 'codex' | 'fly', code: string): string {
  const host = publicUrl.replace(/\/+$/, '');
  return escapeHtml(`npx quellbot-connect ${target} ${code} --host ${host}`);
}

export async function viewConnections(deps: DashboardDeps, login: string, url: URL): Promise<string> {
  const cred = deps.tenant.accountCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const codex = deps.tenant.accountCodexCredentialInfo(login);
  // A latched OAuth rejection is shown here, so a dead ChatGPT connection is
  // visible in the console instead of discovered on a failed run.
  const codexRejectedAt = deps.tenant.codexRejectedAt(login);
  // So is a credential of either lane that a run found the provider refusing.
  const rejected = await rejectedCredentials(deps, login);
  // A freshly minted onboarding code, shown once after the POST redirect.
  const connectCode = (url.searchParams.get('code') ?? '').replace(/[^A-Z0-9-]/gi, '').slice(0, 16);
  const acct = deps.tenant.getAccount(login);
  const defaultLane = acct?.defaultLane === 'codex' ? 'codex' : 'claude';
  const codexModel = acct?.codexModel ?? '';
  const codexEffort = acct?.codexEffort ?? defaultEffort();
  const claudeModel = deps.tenant.getAccountModel(login) ?? '';
  // "Codex default" plus the account's live OpenAI catalog (empty for a ChatGPT
  // token). No hardcoded model ids; a saved id the catalog no longer names is
  // appended by the form itself.
  const [liveCodex, claudeModels] = await Promise.all([
    deps.listCodexModels(login).catch((): ModelInfo[] => []),
    deps.listModels(login).catch(builtinList),
  ]);
  const codexChoices = [...laneStaticModels('codex')];
  // Append the live catalog (API-key accounts only), skipping ids the curated
  // list already names so the dropdown has no duplicates.
  for (const m of liveCodex) if (!codexChoices.some((c) => c.id === m.id)) codexChoices.push(m);
  const lanes = deps.laneStatus(login);
  const mint = (label: string) =>
    `<div class="formactions mt14"><form method="POST" action="/app/api/connect-code"><button class="btn btnp sm" type="submit">${label}</button></form></div>`;
  const copycmd = (id: string, cmd: string) =>
    `<div class="copycmd mt10"><code id="${id}">${cmd}</code><button class="btn btns sm" type="button" onclick="qbCopy('${id}',this)">${icon('copy', 14)}Copy</button></div>`;

  /** The status pill of a lane's credential. */
  const credPill = (lane: 'claude' | 'codex', connected: boolean, bad: boolean): string => {
    const [tone, text] = !connected ? ['', 'Not connected'] : bad ? ['bad', 'Rejected, reconnect'] : ['ok', 'Connected'];
    return `<span class="pill ${tone} p-${lane}" id="${lane}-pill"><span class="dot"></span>${text}</span>`;
  };
  const rejectedBanner = (text: string): string =>
    `<div class="banner bad mb18"><div class="ico">${icon('circle-alert', 16)}</div><div class="msg">${text}</div></div>`;
  const day = (d: Date): string => d.toISOString().slice(0, 10);

  // Both lanes are one card with a segmented switch: the radios sit before the
  // panels so a sibling selector can show exactly one, with no script.
  const claudePane = `<div class="lanepane" id="pane-claude">
    ${cred ? `<div class="credchip mb18"><span class="mono sm ok">${escapeHtml(cred.kind)}</span><span class="mono sm dim">&bull;&bull;&bull;&bull;${escapeHtml(cred.lastFour.replace(/^…/, ''))}</span><span class="ml-a dim sm">${cred.kind === 'claude_oauth_token' ? 'Subscription · flat rate' : 'API key · metered'}</span></div>` : ''}
    ${cred && rejected.claude ? rejectedBanner(`Anthropic rejected this credential on ${day(rejected.claude)}, so a run was stopped. It may have expired or been revoked. Reconnect below to resume.`) : ''}
    <p class="sm">Run one command on the machine where you use Claude Code. It runs <code>claude setup-token</code> for you, you approve in the browser, and the token is connected automatically.</p>
    ${
      connectCode
        ? `${copycmd('cl-cmd', connectCommand(deps.publicUrl, 'claude', connectCode))}<p class="faint sm mt6">Valid for 10 minutes.</p>`
        : mint(cred ? 'Reconnect Claude' : 'Connect Claude')
    }
    <p class="testline mt10" id="claude-line"></p>
    <details class="mt18"><summary>Paste a token or API key instead</summary>
      <p class="faint sm mt10">Run <code>claude setup-token</code> and paste the <code>sk-ant-oat01-…</code> value, or paste an Anthropic API key. Stored encrypted; handed only to the ephemeral machine in your own Fly account, for the length of a run.</p>
      <form method="POST" action="/app/api/credential" class="mt10">
        <div class="row-cred">
          <div class="field"><label for="claude-kind">Credential type</label><select name="kind" id="claude-kind"><option value="claude_oauth_token">Subscription token (recommended)</option><option value="anthropic_api_key">API key</option></select></div>
          <div class="field"><label for="claude-secret">${cred ? 'Replace Claude OAuth token' : 'Claude OAuth token'}</label><input name="secret" id="claude-secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off" class="mono"></div>
        </div>
        <div class="formactions mt14">
          <button class="btn btnp sm" type="submit">${icon('check', 15)}Verify &amp; save</button>
          <button class="btn btns sm" type="button" onclick="qbTest('claude')">Test connection</button>
          ${cred ? '<button class="btn btnd sm ml-a" type="submit" name="secret" value="" onclick="return confirm(&quot;Disconnect this credential? Runs on this lane stop until you connect one again.&quot;)">Disconnect</button>' : ''}
        </div>
      </form>
    </details>
  </div>`;

  const codexPane = `<div class="lanepane" id="pane-codex">
    ${codex ? `<div class="credchip mb18"><span class="mono sm ok">${escapeHtml(codex.kind)}</span><span class="mono sm dim">&bull;&bull;&bull;&bull;${escapeHtml(codex.lastFour.replace(/^…/, ''))}</span></div>` : ''}
    ${
      codexRejectedAt
        ? rejectedBanner(
            `OpenAI rejected this ChatGPT connection on ${day(codexRejectedAt)}, so Codex runs are paused. ChatGPT sessions rotate and expire, so reconnect below to resume.`,
          )
        : codex && rejected.codex
          ? rejectedBanner(
              `OpenAI rejected this credential on ${day(rejected.codex)}, so a run was stopped. It may have expired or been revoked. Reconnect below to resume.`,
            )
          : ''
    }
    <p class="sm">Run one command on the machine where you use Codex. It approves in your browser and connects this account. Nothing to paste back, and your own <code>codex</code> login is untouched.</p>
    ${
      connectCode
        ? `${copycmd('cc-cmd', connectCommand(deps.publicUrl, 'codex', connectCode))}
         <p class="faint sm mt6">Valid for 10 minutes. Swap <code>codex</code> for <code>claude</code> or <code>fly</code> to connect those with the same code.</p>
         <p class="faint sm mt6">On a ChatGPT subscription this uses device-code sign-in, which ChatGPT requires you to enable once under <a href="https://chatgpt.com/#settings/Security" target="_blank" rel="noopener">Settings &rarr; Security</a>. To skip it, set <code>OPENAI_API_KEY</code> before the command and it connects an API key instead.</p>`
        : mint(codex ? 'Reconnect Codex' : 'Connect Codex')
    }
    <p class="testline mt10" id="codex-line"></p>
    <details class="mt18"><summary>Use an OpenAI API key instead</summary>
      <p class="faint sm mt10">An API key is a plain secret with no session to expire, so pasting one here is fine. A <b>ChatGPT subscription</b> should use the command above: its credential rotates on every use, so a pasted copy goes stale.</p>
      <form method="POST" action="/app/api/codex" class="mt10">
        <input type="hidden" name="kind" value="openai_api_key">
        <div class="field"><label for="codex-secret">${codex ? 'Replace with an OpenAI API key' : 'OpenAI credential'}</label><input name="secret" id="codex-secret" type="password" placeholder="sk-..." autocomplete="off" class="mono"></div>
        <div class="formactions mt14"><button class="btn btnp sm" type="submit">${icon('check', 15)}Verify &amp; save</button><button class="btn btns sm" type="button" onclick="qbTest('codex')">Test connection</button>${codex ? '<button class="btn btnd sm ml-a" type="submit" name="secret" value="" onclick="return confirm(&quot;Disconnect this credential? Runs on this lane stop until you connect one again.&quot;)">Disconnect</button>' : ''}</div>
      </form>
    </details>
  </div>`;

  const credCard = `<div class="card p0 credcard">
    <input type="radio" name="credlane" id="cl-claude" class="lanepick"${defaultLane === 'claude' ? ' checked' : ''}>
    <input type="radio" name="credlane" id="cl-codex" class="lanepick"${defaultLane === 'codex' ? ' checked' : ''}>
    <div class="conn-head">
      <div class="ico accent">${icon('key-round', 21)}</div>
      <div class="grow min0"><div class="cardtitle">Model credential</div>
        <p class="dim mt6" style="margin:0;font-size:13.5px;line-height:1.6">Verified live before it saves. Encrypted at rest; handed to a machine in your own cloud for one run.</p></div>
      <span class="lanetabs" role="group" aria-label="Model lane"><label for="cl-claude">Claude</label><label for="cl-codex">Codex</label><span class="ind"></span></span>
      ${credPill('claude', Boolean(cred), Boolean(rejected.claude))}
      ${credPill('codex', Boolean(codex), Boolean(codexRejectedAt ?? rejected.codex))}
    </div>
    <div class="cardpad bt">${claudePane}${codexPane}</div>
  </div>`;

  const githubCard = `<div class="card p0">
    <div class="conn-head"><div class="ico">${icon('github', 21)}</div>
      <div class="grow min0"><div class="cardtitle">GitHub App</div>
        <p class="dim mt6" style="margin:0;font-size:13.5px;line-height:1.6">Install the quellbot App on the repositories it should work on. quellbot only ever sees the repos you pick here.</p></div>
      <span class="pill testing" id="github-pill"><span class="dot"></span>Checking&hellip;</span></div>
    <div class="cardfoot"><a class="btn btns sm" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">${icon('settings', 15)}Manage installation</a><span class="testline" id="github-line">Checking your installations&hellip;</span></div>
  </div>`;

  const flyCard = `<div class="card p0">
    <div class="conn-head"><div class="ico">${icon('flydotio', 21)}</div>
      <div class="grow min0"><div class="cardtitle">Fly.io runner</div>
        <p class="dim mt6" style="margin:0;font-size:13.5px;line-height:1.6">App <code>${escapeHtml(fly ? fly.app : deps.flyDefaults.app || 'quellbot-sandbox')}</code>. Machines are created per run and destroyed when it ends.</p></div>
      <span class="pill ${fly ? 'ok' : 'warn'}" id="fly-pill"><span class="dot"></span>${fly ? 'Connected' : 'Required'}</span></div>
    <div class="cardpad bt">
      <div class="callout wide mb16"><b>Why an org token?</b><span>quellbot creates the sandbox app in your org and destroys each machine after about a minute. Your compute, your isolation.</span></div>
      <p class="sm">Run one command on a machine signed in to flyctl. It reads your token and connects this account.</p>
      ${
        connectCode
          ? `${copycmd('fly-cmd', connectCommand(deps.publicUrl, 'fly', connectCode))}<p class="faint sm mt6">Valid for 10 minutes.</p>`
          : mint(fly ? 'Reconnect Fly.io' : 'Connect Fly.io')
      }
      <details class="mt18"><summary>Paste a token instead</summary>
      <form method="POST" action="/app/api/fly" class="mt10">
        <div class="field"><label for="fly-token">Fly API token</label><input name="apiToken" id="fly-token" type="password" placeholder="FlyV1 …" autocomplete="off" class="mono"></div>
        <details class="mt14"><summary>Advanced - sandbox app &amp; image (optional)</summary>
          <div class="row2 mt12">
            <div class="field"><label for="fly-app">Sandbox app</label><input name="app" id="fly-app" placeholder="${escapeAttr(deps.flyDefaults.app || 'quellbot-sandbox')}" value="${fly ? escapeAttr(fly.app) : ''}" class="mono"></div>
            <div class="field"><label for="fly-image">Image ref</label><input name="image" id="fly-image" placeholder="uses deployment default" class="mono"></div>
          </div>
          <p class="faint sm mt6">Leave blank to use the deployment defaults.</p>
        </details>
        <div class="formactions mt18"><button class="btn btnp sm" type="submit">${icon('check', 15)}Verify &amp; save</button><button class="btn btns sm" type="button" onclick="qbTest('fly')">Test connection</button>${fly ? '<button class="btn btnd sm ml-a" type="submit" name="apiToken" value="" onclick="return confirm(&quot;Disconnect the Fly runner? Runs stop until you connect one again.&quot;)">Disconnect</button>' : ''}</div>
      </form>
      </details>
      <p class="testline mt10" id="fly-line">${fly ? `Connected - app ${escapeHtml(fly.app)}, token ${escapeHtml(fly.lastFour)}` : ''}</p>
    </div>
  </div>`;

  // The same form the Repositories page shows, from one definition: the lane,
  // both catalogs and the codex effort are one setting with one writer, so
  // neither page can offer an answer the other does not have.
  const laneCard = `<div class="card">
    <div class="cardhead"><span class="cardtitle">Model lane ${hint('Which engine quellbot runs by default, and the model it uses on that engine. Any repository can override both under Repositories, Configure.')}</span></div>
    <p class="dim sm mb14 mw62">Codex also takes a reasoning effort: <b>low</b> is quick (3 min), <b>medium</b> is the default (10 min), and <b>high</b> and above are left to think for as long as they need.</p>
    ${modelDefaultsForm({
      idPrefix: 'lane',
      lane: defaultLane,
      lanes,
      claudeModel,
      claude: claudeModels,
      codexModel,
      codexChoices,
      codexEffort,
      to: '/app/connections',
      submitLabel: 'Save lane defaults',
    })}
    ${defaultLane === 'codex' && !codex ? '<p class="testline mt10 warn">Codex is your default lane but no Codex account is connected. Connect one above, or switch the default back to Claude.</p>' : ''}
  </div>`;

  // Two independent column stacks, not grid rows: a short card is followed
  // straight away by the next card in its own column, so neither column has to
  // wait on the other's height and neither ends in dead space. What quellbot
  // runs on goes left, what it reaches out to goes right, which is also the
  // pairing that leaves the two stacks closest in height. Collapsed to one
  // column the DOM order reads credential, lane, GitHub, Fly.
  return `
  ${flash(url)}
  <div class="conngrid">
    <div class="col">${credCard}${laneCard}</div>
    <div class="col">${githubCard}${flyCard}</div>
  </div>`;
}
