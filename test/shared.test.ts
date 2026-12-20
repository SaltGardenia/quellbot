import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { sha256Hex, generateToken, timingSafeEqualStr, verifyWebhookSignature, signCookie, verifyCookie } from '../src/shared/crypto.ts';
import { readFileSync } from 'node:fs';
import { ANTHROPIC_KEY, OPENAI_KEY, redactString, redactDeep } from '../src/shared/redact.ts';
import { fakeOpenAiKeys } from './helpers.ts';
import { computeCostCents, priceFor, isPriced, resolveModel, flyRunCostUsd, overCap } from '../src/shared/cost.ts';
import { knownModels } from '../src/lanes/model-catalog.ts';

test('crypto: sha256Hex is stable and 64 chars', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('crypto: generateToken is unique and url-safe', () => {
  const a = generateToken();
  const b = generateToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test('crypto: timing-safe compare handles equal and unequal lengths', () => {
  assert.ok(timingSafeEqualStr('secret', 'secret'));
  assert.ok(!timingSafeEqualStr('secret', 'Secret'));
  assert.ok(!timingSafeEqualStr('short', 'longer-value'));
});

test('crypto: webhook signature verification', () => {
  const secret = 'whsec';
  const body = '{"hello":"world"}';
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  assert.ok(verifyWebhookSignature(secret, body, sig));
  assert.ok(!verifyWebhookSignature(secret, body + 'tamper', sig));
  assert.ok(!verifyWebhookSignature(secret, body, undefined));
  assert.ok(!verifyWebhookSignature(secret, body, 'sha1=deadbeef'));
});

test('crypto: signed cookie round-trips and rejects tampering', () => {
  const secret = 'sk';
  const cookie = signCookie('user-42', secret);
  assert.equal(verifyCookie(cookie, secret), 'user-42');
  assert.equal(verifyCookie(cookie + 'x', secret), null);
  assert.equal(verifyCookie('nodot', secret), null);
});

test('redact: secret-shaped strings are scrubbed', () => {
  assert.ok(!redactString('token sk-ant-oat01-ABCDEFGHIJKLMNOP123').includes('oat01'));
  assert.ok(!redactString('Authorization: Bearer abcdef0123456789abcd').includes('abcdef0123456789'));
  assert.ok(redactString('ghp_' + 'a'.repeat(36)).includes('[REDACTED]'));
});

test('redact: deep redaction drops secret-named keys', () => {
  const out = redactDeep({ ok: 'yes', apiKey: 'sk-ant-api01-secret', nested: { authorization: 'Bearer xyz' } }) as Record<string, unknown>;
  assert.equal(out['ok'], 'yes');
  assert.equal(out['apiKey'], '[REDACTED]');
  assert.equal((out['nested'] as Record<string, unknown>)['authorization'], '[REDACTED]');
});

// Built at run time from an obviously fake body, so no scanner takes them for real keys.
const FAKE_BODY = 'FAKE-not_a_real_key-'.repeat(3);

test('every sk-ant-<type>- key is redacted, whatever its type', () => {
  for (const type of ['oat01', 'api03', 'usr', 'usr01', 'admin01']) {
    const key = ['sk', 'ant', type, FAKE_BODY].join('-');
    assert.equal(redactString(`401 for ${key}, retrying`), '401 for [REDACTED], retrying', type);
    assert.deepEqual(redactDeep({ events: [{ detail: `used ${key}` }] }), { events: [{ detail: 'used [REDACTED]' }] }, type);
    // The shared pattern carries no state, so the policy gate can test() it line after line.
    assert.ok(ANTHROPIC_KEY.test(key) && ANTHROPIC_KEY.test(key), type);
  }
});

test('ordinary text that mentions Anthropic keys is left alone', () => {
  for (const text of [
    'keys start with sk-ant-',
    'paste the sk-ant-oat01-... value',
    'sk-ant-usr',
    'sk-ant-test',
    'a sk-ant-style-prefix in a sentence',
    'task-antelope-migration-for-the-whole-team',
  ])
    assert.equal(redactString(text), text);
});

test('cost: tiers resolve and price table is present', () => {
  assert.equal(resolveModel('sonnet'), 'claude-sonnet-5-5');
  assert.equal(resolveModel('opus'), 'claude-opus-5-5');
  assert.ok(isPriced('sonnet'));
  assert.ok(!isPriced('gpt-4'));
  for (const m of knownModels('claude')) assert.ok(isPriced(m.id), `${m.id} is offered, so it has a price`);
});

test('cost: list prices, in cents per million tokens', () => {
  const rates = (id: string): number[] => {
    const p = priceFor(id);
    return [p.inputPerMTokCents, p.outputPerMTokCents, p.cacheReadPerMTokCents, p.cacheWritePerMTokCents];
  };
  assert.deepEqual(rates('claude-opus-5-5'), [400, 2000, 20, 500]);
  assert.deepEqual(rates('claude-sonnet-5-5'), [200, 1000, 10, 250]);
  assert.deepEqual(rates('claude-haiku-5-5'), [10, 50, 1, 12.5]);
  assert.deepEqual(rates('claude-fable-5-2'), [800, 4000, 20, 1000]);
  // Saved before this release, still running, still priced.
  assert.deepEqual(rates('claude-opus-5'), [500, 2500, 50, 625]);
  assert.deepEqual(rates('claude-sonnet-5'), [200, 1000, 20, 250]);
  assert.deepEqual(rates('claude-opus-4-6'), [500, 2500, 50, 625]);
  assert.deepEqual(rates('claude-haiku-4-5-20251001'), rates('claude-haiku-4-5'), 'a dated id is priced as its model');
});

test('cost: Haiku 5.5 is priced higher once the prompt, cache included, passes 100K tokens', () => {
  const cents = (u: Parameters<typeof computeCostCents>[0]): number => computeCostCents(u, 'claude-haiku-5-5');
  assert.equal(cents({ inputTokens: 100_000, outputTokens: 1_000_000 }), 51); // 1c in + 50c out
  assert.equal(cents({ inputTokens: 200_000, outputTokens: 1_000_000 }), 260); // 10c in + 250c out
  assert.equal(cents({ inputTokens: 0, cacheReadTokens: 200_000, outputTokens: 1_000_000 }), 251); // 1c read + 250c out
});

test('cost: computeCostCents rounds up and never returns 0 for usage', () => {
  const cents = computeCostCents({ inputTokens: 1_000_000, outputTokens: 0 }, 'claude-sonnet-5');
  assert.equal(cents, 200); // 1M input * 200c/M
  const tiny = computeCostCents({ inputTokens: 1, outputTokens: 0 }, 'claude-sonnet-5');
  assert.equal(tiny, 1); // rounds up
});

test('cost: unknown model throws (never silently free)', () => {
  assert.throws(() => priceFor('mystery-model'));
});

test('cost: overCap gates metered accounts at/over the cap, never subsidized ones', () => {
  // subsidized (flat subscription): never gated, whatever the spend
  assert.equal(overCap(true, 100, 999), false);
  // metered, under cap: allowed
  assert.equal(overCap(false, 100, 99), false);
  // metered, at cap: gated
  assert.equal(overCap(false, 100, 100), true);
  // metered, over cap: gated
  assert.equal(overCap(false, 100, 250), true);
  // no cap (0 or negative): never gated
  assert.equal(overCap(false, 0, 500), false);
  assert.equal(overCap(false, -1, 500), false);
});

test('cost: flyRunCostUsd scales with duration and disables at rate 0', () => {
  assert.equal(flyRunCostUsd(0), 0);
  assert.equal(flyRunCostUsd(-5), 0); // guards against clock skew
  assert.equal(flyRunCostUsd(100, 0.001), 0.1);
  assert.equal(flyRunCostUsd(100, 0), 0); // a deployment can leave infra cost out
  assert.ok(flyRunCostUsd(60) > 0); // default rate is non-zero
});

import { encryptSecret, decryptSecret } from '../src/shared/crypto.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { resolveRunCredential, credentialFromSecret, isMeteredKind } from '../src/tenant/credentials.ts';
import { listCodexModels } from '../src/adapters/providers/models.ts';

test('models: listCodexModels fetches live from OpenAI and drops non-chat modalities', async () => {
  const orig = globalThis.fetch;
  let sawUrl = '';
  globalThis.fetch = (async (url: string | URL) => {
    sawUrl = String(url);
    return new Response(
      JSON.stringify({
        data: [
          { id: 'gpt-5.1' },
          { id: 'o5-mini' },
          { id: 'text-embedding-3-large' },
          { id: 'dall-e-3' },
          { id: 'whisper-1' },
          { id: 'gpt-4o-realtime' },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const models = await listCodexModels({ kind: 'openai_api_key', secret: 'sk-test' });
    const ids = models.map((m) => m.id);
    assert.ok(sawUrl.includes('/v1/models'));
    assert.deepEqual(ids, ['gpt-5.1', 'o5-mini']); // chat/reasoning kept, sorted; media/embeddings dropped
  } finally {
    globalThis.fetch = orig;
  }
});

test('models: listCodexModels returns [] for a ChatGPT token (no platform catalog) without calling fetch', async () => {
  const orig = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    assert.deepEqual(await listCodexModels({ kind: 'chatgpt_token', secret: 'x' }), []);
    assert.equal(called, false); // a subscription token can't list the platform catalog; don't even try
  } finally {
    globalThis.fetch = orig;
  }
});

test('cost: isMeteredKind gates API keys, exempts subscriptions on both lanes', () => {
  // API keys are billed per token -> metered (gated).
  assert.equal(isMeteredKind('anthropic_api_key'), true);
  assert.equal(isMeteredKind('openai_api_key'), true); // Codex on an API key is billed too
  // Subscriptions/logins are flat/prepaid -> not metered.
  assert.equal(isMeteredKind('claude_oauth_token'), false);
  assert.equal(isMeteredKind('chatgpt_token'), false); // ChatGPT/Codex login
  // Unknown / missing kinds fail safe to metered (never silently uncapped).
  assert.equal(isMeteredKind(undefined), true);
  assert.equal(isMeteredKind('some_future_provider_key'), true);
});

test('crypto: encryptSecret round-trips and rejects tampering', () => {
  const key = 'deployment-secret-key';
  const enc = encryptSecret('sk-ant-oat01-TOPSECRET', key);
  assert.notEqual(enc, 'sk-ant-oat01-TOPSECRET');
  assert.equal(decryptSecret(enc, key), 'sk-ant-oat01-TOPSECRET');
  assert.equal(decryptSecret(enc, 'wrong-key'), null);
  assert.equal(decryptSecret(enc.slice(0, -4) + 'AAAA', key), null);
});

test('tenant: credential resolution order (repo > account > deployment)', async () => {
  const t = new TenantStore('k');
  const deployment = credentialFromSecret('DEPLOY', 'anthropic_api_key');

  // nothing set -> deployment default
  assert.equal(resolveRunCredential(t, deployment, 'acme', 'acme/api')?.source, 'deployment');

  // account credential wins over deployment
  await t.setAccountCredential('acme', 'claude_oauth_token', 'ACCOUNT');
  let r = resolveRunCredential(t, deployment, 'acme', 'acme/api');
  assert.equal(r?.source, 'account');
  assert.equal(r?.provider.secret(), 'ACCOUNT');
  assert.equal(r?.provider.kind(), 'claude_oauth_token');

  // repo override wins over account
  await t.setRepoCredential('acme/api', 'anthropic_api_key', 'REPO');
  r = resolveRunCredential(t, deployment, 'acme', 'acme/api');
  assert.equal(r?.source, 'repo');
  assert.equal(r?.provider.secret(), 'REPO');
});

test('tenant: no credential anywhere and no deployment default -> null', () => {
  const t = new TenantStore('k');
  const none = credentialFromSecret('x', 'anthropic_api_key');
  none.markInvalid(); // isConfigured() false
  assert.equal(resolveRunCredential(t, none, 'acme', 'acme/api'), null);
});

test('tenant: account Fly connection resolves and round-trips', async () => {
  const t = new TenantStore('k');
  assert.equal(t.resolveFly('acme', 'acme/api'), null);
  await t.setAccountFly('acme', 'fm2_ACCOUNT', 'acme-sandbox', 'registry.fly.io/acme-sandbox:latest');
  const r = t.resolveFly('acme', 'acme/api');
  assert.equal(r?.apiToken, 'fm2_ACCOUNT');
  assert.equal(r?.app, 'acme-sandbox');
  assert.equal(r?.image, 'registry.fly.io/acme-sandbox:latest');
  assert.equal(t.accountFlyInfo('acme')?.lastFour, '…OUNT');
  await t.clearAccountFly('acme');
  assert.equal(t.resolveFly('acme', 'acme/api'), null);
});

test('lanes: a model chosen for one lane is never handed to the other', async () => {
  const t = new TenantStore('k');
  // The exact trap: pick a Claude model, then switch the account to codex.
  await t.setAccountModel('acme', 'claude-opus-5');
  await t.setDefaultLane('acme', 'codex');
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), '', 'codex must not inherit a Claude id');
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude', 'fallback'), 'claude-opus-5');

  // Same at the repo level: a repo pinned to a Claude model, running on codex.
  await t.setRepoSettings('acme/api', { model: 'claude-sonnet-5', lane: 'codex' });
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), '');

  // And each lane honours its own repo override.
  await t.setRepoSettings('acme/api', { codexModel: 'gpt-5.6-luna' });
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), 'gpt-5.6-luna');
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude', 'fallback'), 'claude-sonnet-5');
});

test('lanes: with nothing pinned, each lane falls back on its own terms', () => {
  const t = new TenantStore('k');
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude', 'platform-default'), 'platform-default');
  assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex', 'platform-default'), '', 'codex picks its own current default');
});

test('redact: OpenAI keys in every format are scrubbed from a log line', () => {
  for (const [format, key] of Object.entries(fakeOpenAiKeys())) {
    const out = redactString(`codex login failed for ${key} (401)`);
    assert.equal(out, 'codex login failed for [REDACTED] (401)', format);
  }
  // Words that only end in "sk", and short ids, are left alone.
  assert.equal(redactString('task-proj-runner disk-cleanup sk-proj-x'), 'task-proj-runner disk-cleanup sk-proj-x');
});

test('redact: the history scan flags the same OpenAI key formats', () => {
  const toml = readFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');
  const rule = /id = "openai-api-key-any-format"[\s\S]*?regex = '''(.+?)'''/.exec(toml);
  assert.ok(rule, '.gitleaks.toml has an OpenAI rule');
  assert.equal(rule[1], OPENAI_KEY.source, 'and it matches what the logger redacts');
  for (const key of Object.values(fakeOpenAiKeys())) assert.match(key, new RegExp(rule[1]!));
});

test('the history scan also knows every Anthropic key type', () => {
  const toml = readFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');
  const rule = /id = "anthropic-api-key-any-type"[\s\S]*?regex = '''(.+?)'''/.exec(toml);
  assert.ok(rule, '.gitleaks.toml has an Anthropic rule');
  for (const type of ['oat01', 'api03', 'usr']) {
    const key = ['sk', 'ant', type, FAKE_BODY].join('-');
    assert.match(key, new RegExp(rule[1]!), type);
    assert.match(key, ANTHROPIC_KEY, type);
  }
});
