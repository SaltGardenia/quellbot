import type { DashboardDeps, InstallStatus, Snapshot } from '../types.ts';
import { credLabel, escapeAttr, escapeHtml, humanCount } from '../format.ts';
import { flash, hint, icon, track } from '../components.ts';
import { hasRunner } from '../account.ts';
import { connectCommand } from './connections.ts';

/**
 * Get started: one guided path from a fresh account to a first run. Every
 * step is computed from live state rather than stored progress, so the page is always honest: connect Fly from your terminal and
 * the step reads done on the next load, no matter where you did it.
 */
export function viewSetup(deps: DashboardDeps, login: string, snap: Snapshot, inst: InstallStatus, url: URL): string {
  const cred = deps.tenant.accountCredentialInfo(login);
  const codex = deps.tenant.accountCodexCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const brain = Boolean(cred || codex);
  const ran = snap.counts.all > 0;
  const connectCode = (url.searchParams.get('code') ?? '').replace(/[^A-Z0-9-]/gi, '').slice(0, 16);
  // A Fly token that verifies but cannot launch machines comes back as
  // `partial`; the Fly step says so in place of the generic flash banner.
  const flyPartial = url.searchParams.get('fly') === 'partial';
  // Pressing "I posted it" reloads this page. Without a marker the reload looks
  // identical to the click doing nothing, which is what it did before.
  const checkedNoRun = url.searchParams.get('checked') === '1' && !ran;
  const states = [inst.installed, brain, hasRunner(deps, login), ran];
  const done = states.filter(Boolean).length;
  const current = states.indexOf(false); // -1 when everything is done

  // One expanded step at a time: done steps collapse to a check and a fact,
  // the current step carries the action, later steps wait their turn.
  const step = (i: number, title: string, tip: string, doneLine: string, body: string): string => {
    const state = states[i] ? 'done' : i === current ? 'now' : 'todo';
    return `<div class="step ${state}">
      <span class="snum">${states[i] ? '&#10003;' : i + 1}</span>
      <div class="grow min0">
        <div class="stitle">${title} ${hint(tip)}</div>
        ${states[i] ? `<div class="sdone">${doneLine}</div>` : state === 'now' ? `<div class="sbody">${body}</div>` : `<div class="stodo">Unlocks after the step above.</div>`}
      </div>
    </div>`;
  };
  const mint = (label: string) =>
    `<form method="POST" action="/app/api/connect-code" class="mt12"><input type="hidden" name="to" value="/app/setup"><button class="btn btns sm" type="submit">${label}</button></form>`;
  const copycmd = (id: string, cmd: string) =>
    `<div class="copycmd mt12"><code id="${id}">${cmd}</code><button class="btn btns sm" type="button" onclick="qbCopy('${id}',this)">${icon('copy', 14)}Copy</button></div>`;

  const privN = (inst.privateRepos ?? []).length;
  const repoN = (inst.repos ?? []).length;
  const install = step(
    0,
    'Install the GitHub App',
    'quellbot only ever sees the repositories you pick, and you can change the set on GitHub at any time.',
    `${repoN} ${repoN === 1 ? 'repository' : 'repositories'} connected${privN ? ` &middot; ${privN} private` : ''}.`,
    `<p class="sbodyp">Pick the repositories quellbot may watch, public or private.</p>
     <a class="btn btnp sm mt12" href="${escapeAttr(deps.installUrl)}">${icon('github', 15)}Install on GitHub</a>`,
  );

  const brainStep = step(
    1,
    'Connect a model',
    'The command verifies your credential live against the provider, then stores it encrypted. It is handed to a machine in your own cloud for one run at a time.',
    cred && codex
      ? `Claude (${escapeHtml(credLabel(cred.kind))}) and Codex (${escapeHtml(credLabel(codex.kind))}) connected.`
      : cred
        ? `Claude connected (${escapeHtml(credLabel(cred.kind))}).`
        : codex
          ? `Codex connected (${escapeHtml(credLabel(codex.kind))}).`
          : '',
    `<p class="sbodyp">Claude or Codex, your own account. You pay your provider directly and quellbot never marks it up.</p>
     ${
       connectCode
         ? `<input type="radio" name="setuplane" id="sl-claude" class="lanepick" checked><input type="radio" name="setuplane" id="sl-codex" class="lanepick">
         <span class="lanetabs mt12" role="group" aria-label="Model lane"><label for="sl-claude">Claude</label><label for="sl-codex">Codex</label><span class="ind"></span></span>
         <div class="lanepane" id="pane-su-claude">${copycmd('su-claude', connectCommand(deps.publicUrl, 'claude', connectCode))}
           <p class="faint sm mt6">Run it where you're signed in to Claude. Valid for 10 minutes. Prefer pasting a key? <a href="/app/connections">Connections</a> has that too.</p></div>
         <div class="lanepane" id="pane-su-codex">${copycmd('su-codex', connectCommand(deps.publicUrl, 'codex', connectCode))}
           <p class="faint sm mt6">Run it where you're signed in to Codex. Valid for 10 minutes. Prefer pasting a key? <a href="/app/connections">Connections</a> has that too.</p></div>
         <a class="btn btnp sm mt12" href="/app/setup">I ran it &middot; verify</a>`
         : `${mint('Get the connect command')}<p class="faint sm mt8">Or paste a key on <a href="/app/connections">Connections</a>.</p>`
     }`,
  );

  const frow = (n: number, text: string, action: string) =>
    `<div class="frow"><span class="n">${n}</span><span class="t">${text}</span>${action ? `<span class="a">${action}</span>` : ''}</div>`;
  // On a Docker deployment the runner is the server's own host: nothing to connect.
  const flyStep =
    deps.runnerBackend === 'docker'
      ? step(
          2,
          'Runner',
          "Every run starts a throwaway container on this server's Docker host, and the container is removed when the run ends.",
          'This deployment runs work in Docker containers on its own host, so there is nothing to connect.',
          '',
        )
      : step(
          2,
          'Connect your Fly.io runner',
          'Why an org token? quellbot creates the sandbox app in your org and destroys each machine when the run ends. Your compute, your isolation.',
          fly
            ? `Connected &middot; sandbox app <code>${escapeHtml(fly.app)}</code>.`
            : deps.deploymentRunner
              ? 'Provided by this deployment. Connect your own to use it instead.'
              : '',
          `<p class="sbodyp">Your repository is only ever cloned into a throwaway machine in your own Fly.io account, and it is destroyed when the run ends.</p>
     ${frow(1, 'Create a free Fly.io account', `<a class="btn btns sm" href="https://fly.io/app/sign-up" target="_blank" rel="noopener">Create account${icon('external-link', 14)}</a>`)}
     ${frow(2, 'Create an access token named <code>quellbot</code>', `<a class="btn btns sm" href="https://fly.io/user/personal_access_tokens" target="_blank" rel="noopener">Open access tokens${icon('external-link', 14)}</a>`)}
     ${frow(3, 'Paste it here, verified live before anything is stored', '')}
     <form method="POST" action="/app/api/fly" class="flyrow">
       <input type="hidden" name="to" value="/app/setup">
       <input class="grow mono" type="password" name="apiToken" placeholder="FlyV1 …" autocomplete="off" aria-label="Fly API token">
       <button class="btn btnp sm" type="submit">Verify &amp; connect</button>
     </form>
     ${flyPartial ? `<div class="flywarn"><b>Token valid, but no payment method is linked.</b> Fly won't launch machines without a card on file. Add one under Fly &rarr; Billing, then verify again, nothing is stored until the check passes.</div>` : ''}
     <div class="hr-label tight"><span></span><span class="mono">Or with the Fly CLI</span><span></span></div>
     ${
       connectCode
         ? `${copycmd('su-fly', connectCommand(deps.publicUrl, 'fly', connectCode))}<p class="faint sm mt6">runs where flyctl is signed in &middot; valid for 10 minutes</p>`
         : mint('Get the connect command')
     }`,
        );

  const runStep = step(
    3,
    'Fire your first run',
    'Slug triggers work too: a new issue starting with one of your trigger slugs starts a run on its own.',
    `${humanCount(snap.counts.all, 'run')} so far. <a href="/app/runs">See runs</a>.`,
    `<p class="sbodyp">Open any issue on a connected repository and leave a comment that is exactly:</p>
     ${copycmd('su-build', '/build')}
     <p class="faint sm mt8">quellbot posts a plan, then a pull request. It never merges, you review everything.</p>
     <a class="btn btnp sm mt12" href="/app/setup?checked=1">I posted it</a>
     ${checkedNoRun ? `<div class="flywarn mt12"><b>No run has arrived yet.</b> quellbot normally picks a comment up within a few seconds. If nothing shows: the comment has to be exactly <code>/build</code>, you need write access on that repository, and the repository has to be one you enabled above. You do not have to wait here, the run appears on Overview whenever it lands.</div>` : ''}`,
  );

  const allDone = current === -1;
  return `${flyPartial ? '' : flash(url)}
  <div class="ob">
    <div class="kick accent">Setup</div>
    <h1 class="obh1">${allDone ? 'All set.' : "Let's get your first run out."}</h1>
    <p class="oblead">Three connections, then one comment on an issue. Everything runs in your own accounts, quellbot keeps nothing but an encrypted credential.</p>
    <div class="obprog">${track(Math.round((done / states.length) * 100))}<span class="obprogn">${done} OF ${states.length} DONE</span></div>
    <div class="steps">${install}${brainStep}${flyStep}${runStep}</div>
    ${
      allDone
        ? `<div class="obdone"><div class="grow min0"><div class="obdone-t">Everything is connected.</div><div class="dim" style="margin-top:4px;font-size:13px">Watch the run land on Overview, the pull request arrives as a review request.</div></div><a class="btn btnp" href="/app">Open the console${icon('arrow-right', 15)}</a></div>`
        : `<p class="faint sm" style="margin:18px 0 0;text-align:center">You can leave this at any time. <a href="/app">Open the console</a> and finish the rest whenever you like.</p>`
    }
  </div>`;
}
