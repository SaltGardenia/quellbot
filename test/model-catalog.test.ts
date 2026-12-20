import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUDE_PING_MODEL,
  configureModelDefaults,
  defaultEffort,
  defaultModel,
  defaultTier,
  effortLevels,
  effortProblem,
  isAllowedModelId,
  knownModels,
  modelDefaultsFrom,
  modelForTier,
  modelIdProblem,
} from '../src/lanes/model-catalog.ts';
import { TenantStore } from '../src/tenant/store.ts';

/** Run `fn` with the deployment defaults an environment gives, then restore the built-in ones. */
async function withDefaults(env: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  configureModelDefaults(modelDefaultsFrom(env));
  try {
    await fn();
  } finally {
    configureModelDefaults(modelDefaultsFrom({}));
  }
}

test('catalog: with no overrides, Claude runs Opus 5.5 and Codex picks its own model', () => {
  assert.equal(defaultTier(modelDefaultsFrom({})), 'opus');
  assert.equal(defaultModel('claude', modelDefaultsFrom({})), 'claude-opus-5-5');
  assert.equal(defaultModel('codex', modelDefaultsFrom({})), '');
  assert.equal(defaultEffort(modelDefaultsFrom({})), 'medium');
});

test('catalog: the deployment tier picks the Claude default, and an exact id beats the tier', () => {
  assert.equal(defaultModel('claude', modelDefaultsFrom({ DEFAULT_MODEL_TIER: 'sonnet' })), 'claude-sonnet-5-5', 'the way to keep Sonnet');
  assert.equal(defaultModel('claude', modelDefaultsFrom({ DEFAULT_MODEL_TIER: 'opus' })), modelForTier('opus'));
  assert.equal(
    defaultModel('claude', modelDefaultsFrom({ DEFAULT_MODEL_TIER: 'opus', DEFAULT_MODEL: 'claude-custom-1' })),
    'claude-custom-1',
  );
  // An unknown tier is not an error; it falls back to the built-in tier.
  assert.equal(defaultModel('claude', modelDefaultsFrom({ DEFAULT_MODEL_TIER: 'huge' })), modelForTier('opus'));
  // A blank id is treated as unset.
  assert.equal(defaultModel('claude', modelDefaultsFrom({ DEFAULT_MODEL: '  ' })), modelForTier('opus'));
});

test('catalog: each lane reads only its own deployment default', () => {
  const env = { DEFAULT_MODEL: 'claude-custom-1', DEFAULT_MODEL_CODEX: 'gpt-custom-1' };
  assert.equal(defaultModel('claude', modelDefaultsFrom(env)), 'claude-custom-1');
  assert.equal(defaultModel('codex', modelDefaultsFrom(env)), 'gpt-custom-1');
});

test('catalog: a valid deployment effort is used, an unknown one reads as unset', () => {
  assert.equal(defaultEffort(modelDefaultsFrom({ DEFAULT_EFFORT_CODEX: 'high' })), 'high');
  assert.equal(defaultEffort(modelDefaultsFrom({ DEFAULT_EFFORT_CODEX: 'turbo' })), 'medium');
});

test('catalog: lanes list their models and efforts', () => {
  const claude = knownModels('claude').map((m) => m.id);
  assert.ok(claude.includes(modelForTier('sonnet')) && claude.includes(modelForTier('opus')));
  const codex = knownModels('codex');
  assert.equal(codex[0]?.id, '', 'the first Codex choice lets Codex pick');
  assert.ok(codex.length > 1);
  assert.deepEqual(effortLevels('claude'), []);
  assert.ok(effortLevels('codex').includes('medium'));
});

test('catalog: the current Claude models are listed by name, and the ones before them stay selectable', () => {
  const names = new Map(knownModels('claude').map((m) => [m.id, m.name]));
  assert.equal(names.get('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(names.get('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(names.get('claude-haiku-5-5'), 'Claude Haiku 5.5');
  assert.equal(names.get('claude-fable-5-2'), 'Claude Fable 5.2');
  for (const id of ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001']) assert.ok(names.has(id), id);
  assert.equal(CLAUDE_PING_MODEL, 'claude-haiku-5-5', 'the credential check uses a current small model');
});

test('catalog: the Codex list names current models, and ids it dropped are still accepted', () => {
  const ids = knownModels('codex').map((m) => m.id);
  assert.deepEqual(ids, ['', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']);
  for (const id of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5']) assert.equal(modelIdProblem('codex', id), null, id);
});

test('catalog: callers get copies, so editing one cannot change the catalog', () => {
  knownModels('codex')[1]!.id = 'changed';
  assert.notEqual(knownModels('codex')[1]?.id, 'changed');
});

test('catalog: every catalog model may be saved on its own lane', () => {
  for (const lane of ['claude', 'codex'] as const) for (const m of knownModels(lane)) assert.equal(modelIdProblem(lane, m.id), null, m.id);
  for (const e of effortLevels('codex')) assert.equal(effortProblem(e), null, e);
});

test('catalog: a custom model id must look like one for its lane', () => {
  for (const id of ['claude-opus-6', 'claude-sonnet-5-20270101', 'claude-3.7-x']) assert.ok(isAllowedModelId('claude', id), id);
  for (const id of ['gpt-6', 'o5-mini', 'ft:gpt-5.6-terra:acme:x:AbC1', 'codex_mini']) assert.ok(isAllowedModelId('codex', id), id);
  const refused: Array<['claude' | 'codex', string]> = [
    ['claude', 'gpt-5.6-sol'], // a Codex id on the Claude lane
    ['claude', 'Claude-Opus-5'],
    ['claude', 'claude-'],
    ['claude', 'claude-opus 5'],
    ['codex', '-m'], // would read as a CLI flag
    ['codex', 'gpt"5'],
    ['codex', '<script>'],
    ['codex', 'javascript:alert(1)'],
    ['codex', 'x'.repeat(101)],
  ];
  for (const [lane, id] of refused) assert.match(modelIdProblem(lane, id) ?? '', /was not saved/, id);
  assert.equal(modelIdProblem('codex', ''), null, 'blank is inherit');
  assert.match(effortProblem('turbo') ?? '', /low, medium, high/);
});

test('precedence: repo beats account beats deployment beats the built-in default', async () => {
  await withDefaults({ DEFAULT_MODEL_CODEX: 'gpt-deploy', DEFAULT_EFFORT_CODEX: 'high' }, async () => {
    const t = new TenantStore('k');
    // Only the deployment says anything.
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), 'gpt-deploy');
    assert.equal(t.resolveCodexEffort('acme', 'acme/api'), 'high');

    // The account default beats the deployment.
    await t.ensureAccount('acme');
    await t.setCodexDefaults('acme', 'gpt-account', 'low');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), 'gpt-account');
    assert.equal(t.resolveCodexEffort('acme', 'acme/api'), 'low');

    // The repository beats the account.
    await t.setRepoSettings('acme/api', { codexModel: 'gpt-repo', effort: 'xhigh' });
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), 'gpt-repo');
    assert.equal(t.resolveCodexEffort('acme', 'acme/api'), 'xhigh');
  });

  await withDefaults({ DEFAULT_MODEL: 'claude-deploy' }, async () => {
    const t = new TenantStore('k');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), 'claude-deploy');
    await t.setAccountModel('acme', 'claude-account');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), 'claude-account');
    await t.setRepoSettings('acme/api', { model: 'claude-repo' });
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), 'claude-repo');
  });

  await withDefaults({}, () => {
    const t = new TenantStore('k');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), modelForTier('opus'));
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), '');
    assert.equal(t.resolveCodexEffort('acme', 'acme/api'), 'medium');
  });
});
