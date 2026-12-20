import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { laneCredentialKinds, laneEfforts, credKindForLane, isLane } from '../src/lanes/index.ts';
import { codexTimeoutMs, CODEX_DISABLED_FEATURES } from '../src/lanes/codex-cli.ts';

test('lane: the two lanes are the only lanes', () => {
  assert.ok(isLane('claude') && isLane('codex') && !isLane('gpt'));
});

test('lane: credential kinds and effort options differ by lane', () => {
  assert.ok(credKindForLane('codex', 'openai_api_key'));
  assert.ok(!credKindForLane('codex', 'claude_oauth_token'));
  assert.ok(credKindForLane('claude', 'anthropic_api_key'));
  assert.deepEqual(laneEfforts('codex'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(laneEfforts('claude'), []); // claude has no effort knob
  assert.ok(laneCredentialKinds('codex').length === 2);
});

/** Every .ts file under a directory. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/**
 * The server files allowed to start a process, and why. Anything new that
 * starts one has to be added here on purpose, where a reviewer sees it.
 */
const PROCESS_STARTERS: Record<string, string> = {};

test('invariant 8: the control plane never starts a model CLI, and its image does not ship one', () => {
  // Agent work happens on runners only. A model CLI started by server code, or
  // either CLI installed in the control-plane image, would put a user's
  // credential and an agent loop next to the database URL and the App key.
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = sources(join(root, 'src')).map((f) => ({ rel: f.slice(root.length), text: readFileSync(f, 'utf8') }));

  // Only the files above may start processes at all, whichever way
  // child_process is imported, so a new launch of any kind in another file
  // fails here. Inside the allowlist the name scan below is a backstop, not a
  // proof: a command held in a variable or an aliased spawn is caught by
  // review of that short list, which is why each entry carries its reason.
  const starters = files
    .filter((f) => /['"](?:node:)?child_process['"]|\bBun\.spawn|\bDeno\.Command/.test(f.text))
    .map((f) => f.rel)
    .sort();
  assert.deepEqual(
    starters,
    Object.keys(PROCESS_STARTERS).sort(),
    'a new file starts processes; add it to PROCESS_STARTERS with a reason if it must',
  );

  // And none of those launches a model CLI: as the command itself, by path
  // (/usr/local/bin/codex) or inside a shell string ('codex exec ...'). Other
  // files cannot start a process at all, and they mention the CLIs freely in
  // prose and help text (`codex login`), so they are not scanned for names.
  const launchesCli = [
    /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\(\s*['"`](?:claude|codex)['"`]/,
    /\/(?:claude|codex)['"`\s]/,
    /['"`][^'"`\n]*\b(?:claude|codex) +-{0,2}[a-z]/,
  ];
  const offenders = files.filter((f) => f.rel in PROCESS_STARTERS && launchesCli.some((re) => re.test(f.text))).map((f) => f.rel);
  assert.deepEqual(offenders, [], 'a process-starting file launches a model CLI');

  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  assert.ok(!/@anthropic-ai\/claude-code|@openai\/codex/.test(dockerfile), 'the control-plane image installs a model CLI');
});

test('codex: the time budget follows the effort, so thorough runs are not cut off', () => {
  // Quick tiers stay bounded; the tiers you pick to think longer are not capped
  // by effort, only by the hang backstop.
  assert.ok(codexTimeoutMs('low') < codexTimeoutMs('medium'));
  assert.ok(codexTimeoutMs('medium') < codexTimeoutMs('high'));
  assert.equal(codexTimeoutMs('high'), codexTimeoutMs('ultra'));
  // An unknown or absent effort must not produce a tiny budget.
  assert.ok(codexTimeoutMs(undefined) >= codexTimeoutMs('medium'));
});

test('codex: a prompt run turns subagents off with the setting that reaches every model', () => {
  // The multi_agent feature flags do not apply to a model whose own settings
  // enable subagents, so the entrypoint passes this as well.
  const entrypoint = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
  assert.match(entrypoint, /CX\+=\(-c agents\.enabled=false /);
});

test('codex: the runner disables every feature on the lockdown list', () => {
  // The feature lockdown is what keeps a headless run from waiting on a human
  // that is not there. The list lives here with its reasons and is applied in
  // the sandbox entrypoint, so drift would silently leave a run able to hang.
  const entrypoint = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8');
  const missing = CODEX_DISABLED_FEATURES.filter((f) => !entrypoint.includes(f));
  assert.deepEqual(missing, [], 'sandbox entrypoint is missing feature disables');
  // The elicitation surfaces are the ones that actually caused the hang.
  for (const f of ['auth_elicitation', 'tool_call_mcp_elicitation', 'guardian_approval']) {
    assert.ok((CODEX_DISABLED_FEATURES as readonly string[]).includes(f), `${f} must stay disabled`);
  }
});
