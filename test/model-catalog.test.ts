import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultEffort, defaultModel, defaultTier, effortLevels, knownModels, modelForTier } from '../src/lanes/model-catalog.ts';
import { TenantStore } from '../src/tenant/store.ts';

/** Run `fn` with some env vars set (or unset), then put them back once it has finished. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (v: Record<string, string | undefined>): void => {
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  };
  apply(vars);
  try {
    await fn();
  } finally {
    apply(saved);
  }
}

const NO_OVERRIDES = {
  DEFAULT_MODEL: undefined,
  DEFAULT_MODEL_TIER: undefined,
  DEFAULT_MODEL_CODEX: undefined,
  DEFAULT_EFFORT_CODEX: undefined,
};

test('catalog: with no overrides, Claude runs the sonnet tier and Codex picks its own model', () => {
  assert.equal(defaultTier({}), 'sonnet');
  assert.equal(defaultModel('claude', {}), modelForTier('sonnet'));
  assert.equal(defaultModel('codex', {}), '');
  assert.equal(defaultEffort({}), 'medium');
});

test('catalog: the deployment tier picks the Claude default, and an exact id beats the tier', () => {
  assert.equal(defaultModel('claude', { DEFAULT_MODEL_TIER: 'opus' }), modelForTier('opus'));
  assert.equal(defaultModel('claude', { DEFAULT_MODEL_TIER: 'opus', DEFAULT_MODEL: 'claude-custom-1' }), 'claude-custom-1');
  // An unknown tier is not an error; it falls back to the built-in tier.
  assert.equal(defaultModel('claude', { DEFAULT_MODEL_TIER: 'huge' }), modelForTier('sonnet'));
  // A blank id is treated as unset.
  assert.equal(defaultModel('claude', { DEFAULT_MODEL: '  ' }), modelForTier('sonnet'));
});

test('catalog: each lane reads only its own deployment default', () => {
  const env = { DEFAULT_MODEL: 'claude-custom-1', DEFAULT_MODEL_CODEX: 'gpt-custom-1' };
  assert.equal(defaultModel('claude', env), 'claude-custom-1');
  assert.equal(defaultModel('codex', env), 'gpt-custom-1');
});

test('catalog: a valid deployment effort is used, an unknown one is ignored', () => {
  assert.equal(defaultEffort({ DEFAULT_EFFORT_CODEX: 'high' }), 'high');
  assert.equal(defaultEffort({ DEFAULT_EFFORT_CODEX: 'turbo' }), 'medium');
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

test('catalog: callers get copies, so editing one cannot change the catalog', () => {
  knownModels('codex')[1]!.id = 'changed';
  assert.notEqual(knownModels('codex')[1]?.id, 'changed');
});

test('precedence: repo beats account beats deployment beats the built-in default', async () => {
  await withEnv({ ...NO_OVERRIDES, DEFAULT_MODEL_CODEX: 'gpt-deploy', DEFAULT_EFFORT_CODEX: 'high' }, async () => {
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

  await withEnv({ ...NO_OVERRIDES, DEFAULT_MODEL: 'claude-deploy' }, async () => {
    const t = new TenantStore('k');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), 'claude-deploy');
    await t.setAccountModel('acme', 'claude-account');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), 'claude-account');
    await t.setRepoSettings('acme/api', { model: 'claude-repo' });
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), 'claude-repo');
  });

  await withEnv(NO_OVERRIDES, () => {
    const t = new TenantStore('k');
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'claude'), modelForTier('sonnet'));
    assert.equal(t.resolveLaneModel('acme', 'acme/api', 'codex'), '');
    assert.equal(t.resolveCodexEffort('acme', 'acme/api'), 'medium');
  });
});
