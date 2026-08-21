/**
 * Credential isolation for the control-plane `claude` CLI. buildClaudeEnv is the
 * seam that decides whether a tenant's review runs on their own token or leaks
 * onto a stray deployment ANTHROPIC_API_KEY. These assert the security-critical
 * env scrub directly (it used to live inside the spawn-promise, untestable).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClaudeEnv } from '../src/shared/claude-cli.ts';

// A base env that has every conflicting Anthropic var set, to prove they are scrubbed.
const DIRTY_BASE: NodeJS.ProcessEnv = {
  ANTHROPIC_API_KEY: 'stray-deployment-key',
  ANTHROPIC_AUTH_TOKEN: 'stray-auth',
  ANTHROPIC_BASE_URL: 'https://evil.example',
  CLAUDE_CODE_OAUTH_TOKEN: 'stray-oauth',
};

test('buildClaudeEnv: oauth kind sets only the OAuth token and scrubs API-key vars', () => {
  const env = buildClaudeEnv({ kind: 'claude_oauth_token', secret: 'oauth-token-fixture' }, DIRTY_BASE);
  assert.equal(env['CLAUDE_CODE_OAUTH_TOKEN'], 'oauth-token-fixture');
  assert.equal(env['ANTHROPIC_API_KEY'], undefined);
  assert.equal(env['ANTHROPIC_AUTH_TOKEN'], undefined);
  assert.equal(env['ANTHROPIC_BASE_URL'], undefined);
});

test('buildClaudeEnv: control-plane secrets never reach the subprocess; safe system vars do', () => {
  const base: NodeJS.ProcessEnv = {
    DATABASE_URL: 'postgres://user:pw@host/db',
    SECRET_KEY: 'super-secret',
    GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----',
    FLY_API_TOKEN: 'fm2_realtoken',
    WEBHOOK_SECRET: 'whsec_x',
    PATH: '/usr/bin', HOME: '/home/app', LC_ALL: 'C',
  };
  const env = buildClaudeEnv({ kind: 'claude_oauth_token', secret: 'x' }, base);
  for (const leak of ['DATABASE_URL', 'SECRET_KEY', 'GITHUB_APP_PRIVATE_KEY', 'FLY_API_TOKEN', 'WEBHOOK_SECRET']) {
    assert.equal(env[leak], undefined, `${leak} must not reach the subprocess`);
  }
  assert.equal(env['PATH'], '/usr/bin'); // the CLI still needs these to run
  assert.equal(env['HOME'], '/home/app');
  assert.equal(env['LC_ALL'], 'C');
});

test('buildClaudeEnv: anthropic_api_key kind sets only the API key and clears the OAuth token', () => {
  const env = buildClaudeEnv({ kind: 'anthropic_api_key', secret: 'api-key-fixture' }, DIRTY_BASE);
  assert.equal(env['ANTHROPIC_API_KEY'], 'api-key-fixture');
  assert.equal(env['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
  assert.equal(env['ANTHROPIC_AUTH_TOKEN'], undefined);
  assert.equal(env['ANTHROPIC_BASE_URL'], undefined);
});

test('buildClaudeEnv: forces the non-interactive / no-egress guards on', () => {
  const env = buildClaudeEnv({ kind: 'claude_oauth_token', secret: 'x' }, {});
  assert.equal(env['CI'], '1');
  assert.equal(env['IS_SANDBOX'], '1');
  assert.equal(env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'], '1');
  assert.equal(env['DISABLE_AUTOUPDATER'], '1');
});
