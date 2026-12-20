import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderConsole } from '../src/console/render.ts';
import { handleDashboard } from '../src/console/router.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeData, fakeReq, fakeRes, linkedAsset, makeDeps, withAccount } from './dashboard-harness.ts';

async function ctx(lanes: { claude: boolean; codex: boolean }, urlStr = 'http://x/app/connections') {
  const tenant = new TenantStore('k');
  await tenant.ensureAccount('acme');
  return {
    account: 'acme',
    user: 'acme',
    accounts: [{ login: 'acme', type: 'User' as const }],
    theme: 'dark' as const,
    url: new URL(urlStr),
    deps: {
      tenant,
      sessionSecret: 's',
      publicUrl: 'http://x',
      installUrl: 'http://i',
      clientId: '',
      clientSecret: '',
      verifyInstall: async () => ({ installed: true, repos: [] }) as never,
      listModels: async () => ({ models: [], source: 'account' }),
      listCodexModels: async () => [],
      createConnectCode: () => ({ code: 'ABCD-2345', expiresInSec: 600 }),
      laneStatus: () => lanes,
      flyDefaults: { app: '', image: '' },
      data: fakeData(),
      alerts: { list: async () => [], unreadCount: async () => 0, dismiss: async () => {} } as never,
    } as never,
  };
}

test('render: an unconnected lane is not selectable', async () => {
  const html = await renderConsole('conn', (await ctx({ claude: true, codex: false })) as never);
  assert.match(html, /<option value="codex"[^>]*disabled/, 'codex must be disabled when not connected');
  assert.doesNotMatch(html, /<option value="claude"[^>]*disabled/, 'claude is connected, so selectable');
});

/** Every connect command a page shows, as the text inside its copy box. */
function connectCommands(html: string): string[] {
  return [...html.matchAll(/<code id="[^"]+">(npx quellbot-connect [^<]*)<\/code>/g)].map((m) => m[1]!);
}

test('render: once a code is issued, each lane shows a command ready to run, naming this instance', async () => {
  const c = await ctx({ claude: true, codex: true }, 'http://x/app/connections?code=ABCD-2345');
  // A trailing slash on PUBLIC_URL must not leak into the pasted command.
  (c.deps as { publicUrl: string }).publicUrl = 'https://quellbot.example.com/';
  const cmds = connectCommands(await renderConsole('conn', c as never));
  assert.deepEqual(cmds.sort(), [
    'npx quellbot-connect claude ABCD-2345 --host https://quellbot.example.com',
    'npx quellbot-connect codex ABCD-2345 --host https://quellbot.example.com',
    'npx quellbot-connect fly ABCD-2345 --host https://quellbot.example.com',
  ]);
});

test('setup: every connect command on Get started names this instance', async () => {
  // The model step shows Claude and Codex commands; once a model is connected
  // the Fly step shows its own. Render both states so no command is missed.
  const host = 'https://quellbot.example.com';
  const render = async (tenant: TenantStore): Promise<string[]> => {
    const deps = makeDeps(tenant);
    deps.publicUrl = host;
    const res = fakeRes();
    await handleDashboard(fakeReq('GET', '/app/setup?code=ABCD-2345', { login: 'acme' }), res, deps);
    return connectCommands(res.body);
  };
  const fresh = await render(await withAccount('acme'));
  const withModel = await withAccount('acme');
  await withModel.setAccountCredential('acme', 'anthropic_api_key', 'sk-ant-test');
  const later = await render(withModel);
  assert.deepEqual(fresh.sort(), [
    `npx quellbot-connect claude ABCD-2345 --host ${host}`,
    `npx quellbot-connect codex ABCD-2345 --host ${host}`,
  ]);
  assert.deepEqual(later, [`npx quellbot-connect fly ABCD-2345 --host ${host}`]);
});

test('render: connecting a lane is the primary action, pasting is not', async () => {
  const html = await renderConsole('conn', (await ctx({ claude: true, codex: false })) as never);
  // One card per lane, each leading with connect; the paste form is tucked away.
  assert.ok(html.includes('Connect Codex'), 'the lane card offers connecting');
  assert.ok(html.includes('Use an OpenAI API key instead'), 'pasting is the fallback, behind a disclosure');
  assert.doesNotMatch(html, /Connect from your machine/, 'the separate connect card is gone');
});

test('render: the connections cards read in one order, with nothing stranded in an empty row', async () => {
  const html = await renderConsole('conn', (await ctx({ claude: true, codex: true })) as never);
  // The page is two column stacks rather than rows of cards, so a short card is
  // followed straight away by the next one. Collapsed to a single column that
  // has to stay the order the settings are worked through.
  const order = ['Model credential', 'Save lane defaults', 'Manage installation', 'Fly API token'].map(
    (mark) => [mark, html.indexOf(mark)] as const,
  );
  for (const [mark, at] of order) assert.ok(at >= 0, `${mark} is on the page`);
  const seen = order.map(([, at]) => at);
  assert.deepEqual(
    seen,
    [...seen].sort((a, b) => a - b),
    `read in order: ${order.map(([m]) => m).join(', ')}`,
  );
});

/**
 * How many times a page loads the console script, after checking the link
 * serves it. The dropdown enhancement lives in that one file, so a page that
 * loads it once enhances every select once.
 */
async function consoleScripts(html: string): Promise<number> {
  const js = await linkedAsset(html, 'js');
  assert.equal(js.statusCode, 200);
  assert.match(String(js.headers['content-type']), /^text\/javascript/);
  return (html.match(/<script src="\/app\/assets\/console\.js[^"]*" defer><\/script>/g) ?? []).length;
}

test('render: a dropdown is still a real select, and the styled one ships once a page', async () => {
  const html = await renderConsole('conn', (await ctx({ claude: true, codex: false })) as never);
  // Named, id'd and posted exactly as before: with JavaScript off the form is
  // unchanged, and the enhancement is one page-level script, not one per menu.
  const selects = (html.match(/<select\b[^>]*\bname="/g) ?? []).length;
  assert.ok(selects >= 4, `connections posts its selects (found ${selects})`);
  // The posted name is the contract the server reads; the id is decoration.
  assert.match(html, /<select id="[^"]+" name="defaultLane">/);
  assert.equal(await consoleScripts(html), 1);
});

test('render: the repository modal keeps its named selects and ships the same one script', async () => {
  const html = await renderConsole('repos', (await ctx({ claude: true, codex: true })) as never);
  for (const name of ['lane', 'model', 'codexModel', 'autoBuild', 'effort']) {
    assert.match(html, new RegExp(`<select name="${name}"`), `the modal still posts ${name}`);
  }
  assert.equal(await consoleScripts(html), 1);
});

test('render: the console draws its own checkboxes, and the controls that draw their own out-rank it', async () => {
  const css = (await linkedAsset(await renderConsole('repos', (await ctx({ claude: true, codex: true })) as never), 'css')).body;
  // The native control is painted by the OS and ignores the palette, so a stark
  // white system square sat in every dark repository row until this rule.
  assert.match(css, /input\[type="checkbox"\]\{[^}]*appearance:none/);

  // The switch toggle hides the input and draws its own box. Its reset is
  // `.toggle input`, which ties (0,1,1) with `input[type="checkbox"]` and would
  // then be settled by source order: it names the type, or every switch on
  // Triggers becomes a square.
  assert.match(css, /\.toggle input\[type="checkbox"\]\{/, 'the switch out-ranks the generic rule');
});

test('repositories: the run env field keeps one variable per line', async () => {
  const html = await renderConsole('repos', (await ctx({ claude: true, codex: false }, 'http://x/app/repositories')) as never);
  assert.match(html, /<textarea[^>]*\bid="f_env"/, 'the env field is a multi-line textarea');
  assert.doesNotMatch(html, /<input[^>]*\bid="f_env"/, 'a single-line input would merge the variables');
});

test('render: the review switch says what turning it off does, and that large pull requests are still reviewed', async () => {
  const html = await renderConsole('triggers', (await ctx({ claude: true, codex: false }, 'http://x/app/triggers')) as never);
  assert.match(html, /Off: no automatic reviews, and <code>\/review<\/code>, <code>\/explain<\/code> and @-mentions go unanswered too/);
  assert.match(html, /Only people with write access can ask/);
  assert.match(html, /still reviewed in full/);
  assert.doesNotMatch(html, /only reviews its own|instead of reviewing/);
});
