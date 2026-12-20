/**
 * The live Claude list: whose credential it is asked with, what one account
 * may see of another's, and what the pickers say when it did not load.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listModels, type ModelCredential, type ModelList } from '../src/adapters/providers/models.ts';
import { knownModels, configureModelDefaults, modelDefaultsFrom } from '../src/lanes/model-catalog.ts';
import { createConsoleDeps, type ConsoleWiring } from '../src/server/console-deps.ts';
import { credentialFromSecret } from '../src/tenant/credentials.ts';
import { handleDashboard } from '../src/console/router.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';

interface Row {
  id: string;
  display_name?: string;
  created_at?: string;
}

/** Answer Anthropic's model list by the credential it was asked with; returns the credentials seen. */
async function withAnthropic<T>(
  answer: (secret: string) => { status?: number; data?: Row[] } | 'down',
  fn: (asked: string[]) => Promise<T>,
): Promise<T> {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const h = init?.headers as Record<string, string>;
    const secret = h['x-api-key'] ?? h['authorization']!.replace('Bearer ', '');
    asked.push(secret);
    const a = answer(secret);
    if (a === 'down') throw new Error('network');
    return new Response(JSON.stringify({ data: a.data ?? [] }), { status: a.status ?? 200 });
  }) as typeof fetch;
  try {
    return await fn(asked);
  } finally {
    globalThis.fetch = real;
  }
}

const key = (secret: string): ModelCredential => ({ kind: 'anthropic_api_key', secret });
const ids = (l: ModelList): string[] => l.models.map((m) => m.id);

test('live list: newest first, with display names, and nothing that is not a Claude model', async () => {
  await withAnthropic(
    () => ({
      data: [
        { id: 'claude-old', display_name: 'Claude Old', created_at: '2026-01-01T00:00:00Z' },
        { id: 'other-model', created_at: '2026-12-01T00:00:00Z' },
        { id: 'claude-new', created_at: '2026-11-01T00:00:00Z' },
      ],
    }),
    async () => {
      const l = await listModels({ account: 'order', own: key('k-order') });
      assert.deepEqual(l, {
        models: [
          { id: 'claude-new', name: 'claude-new' },
          { id: 'claude-old', name: 'Claude Old' },
        ],
        source: 'account',
      });
    },
  );
});

test('live list: the account credential is asked first, and the deployment one only when it fails', async () => {
  await withAnthropic(
    (s) => (s === 'own-bad' ? { status: 401 } : { data: [{ id: `claude-for-${s}` }] }),
    async (asked) => {
      const good = await listModels({ account: 'first', own: key('own-good'), deployment: key('server') });
      assert.deepEqual([good.source, ids(good)], ['account', ['claude-for-own-good']]);
      assert.deepEqual(asked, ['own-good'], 'the deployment credential was not needed');

      const bad = await listModels({ account: 'first', own: key('own-bad'), deployment: key('server') });
      assert.deepEqual([bad.source, ids(bad)], ['deployment', ['claude-for-server']]);
      assert.deepEqual(bad.account, { reason: 'rejected', status: 401 });
    },
  );
});

test('live list: one account never reads a list another account fetched', async () => {
  let n = 0;
  await withAnthropic(
    () => ({ data: [{ id: `claude-call-${++n}` }] }),
    async (asked) => {
      const req = (account: string) => ({ account, deployment: key('shared-server-key') });
      assert.deepEqual(ids(await listModels(req('iso-a'))), ['claude-call-1']);
      assert.deepEqual(ids(await listModels(req('iso-b'))), ['claude-call-2'], 'same credential, another account: asked again');
      assert.deepEqual(ids(await listModels(req('ISO-A'))), ['claude-call-1'], 'the account has its own cached list');
      assert.equal(asked.length, 2);
      assert.deepEqual(ids(await listModels({ account: 'iso-a', own: key('a-new-key') })), ['claude-call-3'], 'a new credential is asked');
    },
  );
});

test('live list: a failure is reported, shown as the built-in list, and not cached', async () => {
  let reply: { status?: number; data?: Row[] } | 'down' = { status: 403 };
  await withAnthropic(
    () => reply,
    async () => {
      const req = { account: 'fails', own: key('k-fails') };
      const refused = await listModels(req);
      assert.deepEqual(refused, { models: knownModels('claude'), source: 'builtin', account: { reason: 'rejected', status: 403 } });
      reply = 'down';
      assert.deepEqual((await listModels(req)).account, { reason: 'unavailable' });
      reply = { status: 500 };
      assert.deepEqual((await listModels(req)).account, { reason: 'unavailable' });
      reply = { data: [{ id: 'claude-back' }] };
      assert.deepEqual(ids(await listModels(req)), ['claude-back']);
    },
  );
  assert.deepEqual(await listModels({ account: 'nobody' }), { models: knownModels('claude'), source: 'builtin' });
});

test('live list: both credentials refused reports both, with the built-in list', async () => {
  await withAnthropic(
    (s) => ({ status: s === 'both-own' ? 401 : 403 }),
    async (asked) => {
      assert.deepEqual(await listModels({ account: 'both', own: key('both-own'), deployment: key('both-server') }), {
        models: knownModels('claude'),
        source: 'builtin',
        account: { reason: 'rejected', status: 401 },
        deployment: { reason: 'rejected', status: 403 },
      });
      assert.deepEqual(asked, ['both-own', 'both-server']);
    },
  );
});

test('live list: the console asks with the signed-in account, then the deployment', async () => {
  const tenant = new TenantStore('k');
  await tenant.ensureAccount('wired');
  await tenant.setAccountCredential('wired', 'anthropic_api_key', 'wired-own');
  const deps = createConsoleDeps({
    config: { oauth: { clientId: '', clientSecret: '' }, deploymentFly: {}, runnerBackend: 'docker' },
    tenant,
    credential: credentialFromSecret('wired-server', 'anthropic_api_key'),
    github: { configured: true },
  } as unknown as ConsoleWiring);
  await withAnthropic(
    (s) => ({ data: [{ id: `claude-for-${s}` }] }),
    async (asked) => {
      assert.deepEqual(ids(await deps.listModels('wired')), ['claude-for-wired-own']);
      assert.deepEqual(ids(await deps.listModels('someone-else')), ['claude-for-wired-server']);
      assert.deepEqual(asked, ['wired-own', 'wired-server']);
    },
  );
});

async function pages(list: ModelList, setup?: (t: TenantStore) => Promise<void>): Promise<{ repos: string; conn: string }> {
  const tenant = new TenantStore('test-session-secret');
  await tenant.ensureAccount('alice');
  await setup?.(tenant);
  const deps = makeDeps(tenant, { install: { installed: true, repos: ['alice/api'], detail: '' } });
  deps.listModels = async () => list;
  const get = async (path: string): Promise<string> => {
    const res = fakeRes();
    await handleDashboard(fakeReq('GET', path, { login: 'alice' }), res, deps);
    return res.body;
  };
  return { repos: await get('/app/repositories'), conn: await get('/app/connections') };
}

/** The blank choice of a select, by its id. */
function blank(html: string, id: string): string {
  return new RegExp(`<select[^>]* id="${id}"[^>]*>\\s*<option value=""[^>]*>([^<]*)<`).exec(html)?.[1] ?? '(none)';
}

test('pickers: the platform default names the model it is', async () => {
  const live: ModelList = { models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet, live name' }], source: 'account' };
  const { repos, conn } = await pages(live);
  for (const html of [repos, conn]) assert.match(html, /<option value="" selected>Platform default \(Claude Opus 5\.5\)</);
  assert.equal(blank(repos, 'f_model'), 'Platform default (Claude Opus 5.5)', 'the repository picker says what it would inherit');

  configureModelDefaults(modelDefaultsFrom({ DEFAULT_MODEL_TIER: 'sonnet', DEFAULT_MODEL_CODEX: 'gpt-6.2-sol' }));
  try {
    const set = await pages(live);
    assert.match(set.conn, /Platform default \(Sonnet, live name\)/, 'the server setting decides, and the live name wins');
    assert.match(set.conn, /<option value=""[^>]*>Platform default \(gpt-6\.2-sol/, 'and the same for Codex');
    configureModelDefaults(modelDefaultsFrom({ DEFAULT_MODEL: 'claude-custom-1' }));
    assert.match((await pages(live)).conn, /Platform default \(claude-custom-1\)/, 'an unknown id is shown as it is');
  } finally {
    configureModelDefaults(modelDefaultsFrom({}));
  }
});

test('pickers: a repository inherits the account default by name once there is one', async () => {
  const { repos } = await pages({ models: [], source: 'account' }, async (t) => {
    await t.setAccountModel('alice', 'claude-sonnet-5');
    await t.setCodexDefaults('alice', 'gpt-6-luna', 'low');
  });
  assert.equal(blank(repos, 'f_model'), 'Inherit account default (Claude Sonnet 5)');
  assert.match(blank(repos, 'f_codexmodel'), /^Inherit account default \(gpt-6-luna/);
});

test('pickers: a list that is not live says so, and says when the credential was refused', async () => {
  const models = knownModels('claude');
  const rejected = { reason: 'rejected', status: 401 } as const;
  const cases: Array<[ModelList, RegExp | null]> = [
    [{ models, source: 'account' }, null],
    [{ models, source: 'deployment' }, null],
    [{ models, source: 'builtin', account: rejected }, /Anthropic rejected your Claude credential \(401\)\. This is the built-in list\./],
    [{ models, source: 'builtin', deployment: rejected }, /Anthropic rejected the server&#39;s Claude credential \(401\)\./],
    [{ models, source: 'builtin', account: { reason: 'unavailable' } }, /Anthropic could not be reached\. This is the built-in list\./],
    [
      { models, source: 'builtin', account: rejected, deployment: rejected },
      /rejected your Claude credential \(401\)\. This is the built-in/,
    ],
    [
      { models, source: 'builtin', account: { reason: 'unavailable' }, deployment: rejected },
      /rejected the server&#39;s Claude credential \(401\)/,
    ],
    [{ models, source: 'builtin' }, /This is the built-in list\. Connect a Claude credential/],
    [
      { models, source: 'deployment', account: rejected },
      /rejected your Claude credential \(401\), so this list comes from the server&#39;s/,
    ],
  ];
  for (const [list, want] of cases) {
    const p = await pages(list);
    for (const html of [p.repos, p.conn]) {
      if (want) assert.match(html, want);
      else assert.doesNotMatch(html, /built-in list|rejected your/);
    }
  }
});
