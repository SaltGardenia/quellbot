import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderConsole } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';

function ctx(lanes: { claude: boolean; codex: boolean }, urlStr = 'http://x/app/connections') {
  const tenant = new TenantStore('k');
  tenant.ensureAccount('acme', 'test', {});
  return {
    login: 'acme', isAdmin: false, theme: 'dark' as const,
    url: new URL(urlStr),
    deps: {
      tenant, sessionSecret: 's', publicUrl: 'http://x', installUrl: 'http://i',
      adminLogins: new Set<string>(), openSignup: true, clientId: '', clientSecret: '',
      verifyInstall: async () => ({ installed: true, repos: [] }) as never,
      listModels: async () => [], listCodexModels: async () => [],
      createConnectCode: () => ({ code: 'ABCD-2345', expiresInSec: 600 }),
      laneStatus: () => lanes,
      flyDefaults: { app: '', image: '' },
      data: { snapshot: async () => ({ runs: [], activeCount: 0, spendCents: 0, monthlyCapCents: 0, perRunCapCents: 0, maxCalls: 0, subsidized: false, subsidizedCents: 0, infraUsd: 0 }) } as never,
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
