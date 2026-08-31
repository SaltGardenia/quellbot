import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderConsole, consentPage } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeData } from './dashboard-harness.ts';

function ctx(lanes: { claude: boolean; codex: boolean }, urlStr = 'http://x/app/connections') {
  const tenant = new TenantStore('k');
  tenant.ensureAccount('acme', 'test', {});
  return {
    login: 'acme', isAdmin: false, theme: 'dark' as const,
    url: new URL(urlStr),
    deps: {
      tenant, sessionSecret: 's', publicUrl: 'http://x', installUrl: 'http://i',
      adminLogins: new Set<string>(), clientId: '', clientSecret: '',
      verifyInstall: async () => ({ installed: true, repos: [] }) as never,
      listModels: async () => [], listCodexModels: async () => [],
      createConnectCode: () => ({ code: 'ABCD-2345', expiresInSec: 600 }),
      laneStatus: () => lanes,
      flyDefaults: { app: '', image: '' },
      data: fakeData(),
      alerts: { list: async () => [], unreadCount: async () => 0, dismiss: async () => {} } as never,
    } as never,
  };
}

test('render: an unconnected lane is not selectable', async () => {
  const html = await renderConsole('conn', ctx({ claude: true, codex: false }) as never);
  assert.match(html, /<option value="codex"[^>]*disabled/, 'codex must be disabled when not connected');
  assert.doesNotMatch(html, /<option value="claude"[^>]*disabled/, 'claude is connected, so selectable');
});

test('render: once a code is issued, each lane shows a command ready to run', async () => {
  const html = await renderConsole('conn', ctx({ claude: true, codex: true }, 'http://x/app/connections?code=ABCD-2345') as never);
  assert.ok(html.includes('npx quellbot-connect codex ABCD-2345'));
  assert.ok(html.includes('npx quellbot-connect claude ABCD-2345'));
  assert.ok(html.includes('npx quellbot-connect fly ABCD-2345'));
});

test('render: connecting a lane is the primary action, pasting is not', async () => {
  const html = await renderConsole('conn', ctx({ claude: true, codex: false }) as never);
  // One card per lane, each leading with connect; the paste form is tucked away.
  assert.ok(html.includes('Connect Codex'), 'the lane card offers connecting');
  assert.ok(html.includes('Use an OpenAI API key instead'), 'pasting is the fallback, behind a disclosure');
  assert.doesNotMatch(html, /Connect from your machine/, 'the separate connect card is gone');
});

test('render: the connections cards read in one order, with nothing stranded in an empty row', async () => {
  const html = await renderConsole('conn', ctx({ claude: true, codex: true }) as never);
  // The page is two column stacks rather than rows of cards, so a short card is
  // followed straight away by the next one. Collapsed to a single column that
  // has to stay the order the settings are worked through.
  const order = ['Model credential', 'Save lane defaults', 'Manage installation', 'Fly API token']
    .map((mark) => [mark, html.indexOf(mark)] as const);
  for (const [mark, at] of order) assert.ok(at >= 0, `${mark} is on the page`);
  const seen = order.map(([, at]) => at);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), `read in order: ${order.map(([m]) => m).join(', ')}`);
});

test('render: a dropdown is still a real select, and the styled one ships once a page', async () => {
  const html = await renderConsole('conn', ctx({ claude: true, codex: false }) as never);
  // Named, id'd and posted exactly as before: with JavaScript off the form is
  // unchanged, and the enhancement is one page-level script, not one per menu.
  const selects = (html.match(/<select\b[^>]*\bname="/g) ?? []).length;
  assert.ok(selects >= 4, `connections posts its selects (found ${selects})`);
  // The posted name is the contract the server reads; the id is decoration.
  assert.match(html, /<select id="[^"]+" name="defaultLane">/);
  assert.equal((html.match(/<script id="qbsel">/g) ?? []).length, 1);
});

test('render: the repository modal keeps its named selects and ships the same one script', async () => {
  const html = await renderConsole('repos', ctx({ claude: true, codex: true }) as never);
  for (const name of ['lane', 'model', 'codexModel', 'autoBuild', 'effort']) {
    assert.match(html, new RegExp(`<select name="${name}"`), `the modal still posts ${name}`);
  }
  assert.equal((html.match(/<script id="qbsel">/g) ?? []).length, 1);
});

test('render: the console draws its own checkboxes, and the controls that draw their own out-rank it', async () => {
  const html = await renderConsole('repos', ctx({ claude: true, codex: true }) as never);
  // The native control is painted by the OS and ignores the palette, so a stark
  // white system square sat in every dark repository row until this rule.
  assert.match(html, /input\[type="checkbox"\]\{[^}]*appearance:none/);

  // The switch toggle and the consent tick hide the input and draw their own
  // box. Their reset is `.toggle input` / `.agree input`, which ties (0,1,1)
  // with `input[type="checkbox"]` and would then be settled by source order:
  // both name the type, or every switch on Triggers becomes a square.
  assert.match(html, /\.toggle input\[type="checkbox"\]\{/, 'the switch out-ranks the generic rule');
  assert.match(consentPage('dark', 'acme', false), /\.agree input\[type="checkbox"\]\{/, 'so does the consent tick');
});
