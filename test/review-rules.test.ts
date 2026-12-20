/**
 * Review rules: quellbot's focused rules (prompts/rules/) and a repository's
 * own `review.rules` reach a review pass only when the files in that pass
 * match them, quellbot's in the system prompt and the repository's fenced as
 * repository config.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewDiff } from '../src/features/review/analyze.ts';
import { createReviewFeature } from '../src/features/review/index.ts';
import { diffFiles, selectRules } from '../src/features/review/rules.ts';
import { collectDiff } from '../src/features/shared/diff.ts';
import { validateConfig } from '../src/config/schema.ts';
import { loadReviewRules, reviewRules } from '../src/prompts/rules.ts';
import type { EngineResult, PullFile } from '../src/ports/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { auditFences } from './fence-audit.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';

const CRED = { kind: 'claude_oauth_token' as const, secret: 'x' };
const MODEL = 'claude-sonnet-5';
const OK = '{"summary":"ok","walkthrough":[],"findings":[]}';

/** One changed file, with `added` as its new lines. */
function file(filename: string, added: string[], removed: string[] = []): PullFile {
  const patch = [`@@ -1,${removed.length} +1,${added.length} @@`, ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join('\n');
  return { filename, status: 'modified', additions: added.length, deletions: removed.length, patch };
}

/** The names of quellbot's rules chosen for these files. */
function chosen(...files: PullFile[]): string[] {
  return selectRules(collectDiff(files), reviewRules(), []).builtin.map((r) => r.name);
}

/** A stub model that records the system prompt and user message of every call. */
function recorder(reply = OK) {
  const calls: Array<{ system: string; user: string }> = [];
  const run = async (_c: unknown, _m: string, system: string, user: string): Promise<EngineResult | null> => {
    calls.push({ system, user });
    return { text: reply };
  };
  return { run, calls };
}

// ---- matching ----

test('rules: the files of a diff are read from its headers, each with only its added lines', () => {
  const diff = collectDiff([
    file('src/a.ts', ['const a = 1;'], ['const a = 0;']),
    file('db/migrations/0002_users.sql', ['ALTER TABLE x;']),
  ]);
  assert.deepEqual(diffFiles(diff), [
    { path: 'src/a.ts', added: ['const a = 1;'] },
    { path: 'db/migrations/0002_users.sql', added: ['ALTER TABLE x;'] },
  ]);
  assert.deepEqual(diffFiles('no headers at all\n+not a file'), []);
});

test('rules: each language and path gets its own focused rules, and only those', () => {
  assert.deepEqual(chosen(file('src/parse.ts', ['const x = items.find((i) => i.ok);'])), ['typescript-javascript']);
  assert.deepEqual(chosen(file('web/app.jsx', ['export const App = () => null;'])), ['typescript-javascript']);
  assert.deepEqual(chosen(file('pkg/cache/cache.go', ['go func() { c.items[k] = v }()'])), ['concurrency']);
  assert.deepEqual(chosen(file('src/main/java/Pool.java', ['private final Map<String, Conn> conns;'])), ['concurrency']);
  assert.deepEqual(chosen(file('crates/core/src/lib.rs', ['let guard = state.lock().unwrap();'])), ['concurrency']);
  assert.deepEqual(chosen(file('db/migrations/0007_add_index.sql', ['CREATE INDEX users_email ON users (email);'])), ['sql-migrations']);
  assert.deepEqual(chosen(file('.env.example', ['API_KEY=changeme'])), ['secrets-auth']);
  assert.deepEqual(chosen(file('deploy/fly.toml', ['[env]'])), ['secrets-auth']);
  // An auth path in TypeScript gets both checklists.
  assert.deepEqual(chosen(file('src/auth/session.ts', ['return token === expected;'])), ['secrets-auth', 'typescript-javascript']);
  // Files no rule is about get none.
  assert.deepEqual(chosen(file('README.md', ['# Hello']), file('docs/logo.svg', ['<svg/>'])), []);
});

test('rules: the injection rule needs code that builds a query or runs a command, not just a source file', () => {
  assert.deepEqual(chosen(file('src/util.ts', ['export const add = (a: number, b: number) => a + b;'])), ['typescript-javascript']);
  for (const line of [
    "const rows = await db.query('SELECT * FROM users WHERE id = ' + id);",
    "execSync('git log ' + ref);",
    "import { spawn } from 'node:child_process';",
  ]) {
    assert.deepEqual(chosen(file('src/data.ts', [line])), ['injection', 'typescript-javascript'], line);
  }
  assert.deepEqual(chosen(file('app/models.py', ['cursor.execute("DELETE FROM jobs WHERE id = %s" % job_id)'])), ['injection']);
  assert.deepEqual(chosen(file('cmd/run.go', ['out, err := exec.Command("sh", "-c", script).Output()'])), ['concurrency', 'injection']);
  // A removed query does not count: only what the change adds is under review.
  assert.deepEqual(chosen(file('src/data.ts', ['const rows = await repo.findAll();'], ['db.query("SELECT 1")'])), [
    'typescript-javascript',
  ]);
  // Nor does a query in a file the rule is not about.
  assert.deepEqual(chosen(file('docs/queries.md', ['SELECT name FROM users'])), []);
  // A regular expression's exec() is not a command.
  assert.deepEqual(chosen(file('src/re.ts', ['const m = /a(b)/.exec(text);'])), ['typescript-javascript']);
});

test("rules: a repository's rules match by their own paths", () => {
  const repo = [
    { paths: ['src/api/**'], instructions: 'Every handler validates its input.' },
    { paths: ['**/*.sql'], instructions: 'Migrations must be reversible.' },
  ];
  const diff = collectDiff([file('src/api/users.ts', ['export async function get() {}'])]);
  assert.deepEqual(
    selectRules(diff, [], repo).repo.map((r) => r.instructions),
    ['Every handler validates its input.'],
  );
  assert.deepEqual(selectRules(collectDiff([file('src/lib.ts', ['x'])]), [], repo).repo, []);
});

// ---- the rule files ----

/** A throwaway rules directory. */
function rulesDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-rules-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test('rules: the shipped rule files load, each with a purpose, globs and text', () => {
  const rules = reviewRules();
  assert.deepEqual(
    rules.map((r) => r.name),
    ['concurrency', 'injection', 'secrets-auth', 'sql-migrations', 'typescript-javascript'],
  );
  for (const r of rules) {
    assert.ok(r.purpose && r.paths.length && r.body, r.name);
    assert.ok(!r.body.includes(String.fromCharCode(0x2014)), `${r.name} contains an em dash`);
  }
});

test('rules: a malformed rule file fails at load', () => {
  const rule = (front: string, body = 'Check it.') => `---\n${front}\n---\n${body}\n`;
  assert.throws(() => loadReviewRules(rulesDir({ 'a.md': rule('name: b\npurpose: p\npaths: **/*.ts') })), /does not match the file name/);
  assert.throws(() => loadReviewRules(rulesDir({ 'a.md': rule('name: a\npaths: **/*.ts') })), /purpose/);
  assert.throws(() => loadReviewRules(rulesDir({ 'a.md': rule('name: a\npurpose: p') })), /needs paths/);
  assert.throws(
    () => loadReviewRules(rulesDir({ 'a.md': rule('name: a\npurpose: p\npaths: **/*.ts\ncontent: (unclosed') })),
    /regular expression/,
  );
  assert.throws(() => loadReviewRules(rulesDir({ 'a.md': rule('name: a\npurpose: p\npaths: **/*.ts', 'Use {{x}}.') })), /plain text/);
  assert.throws(() => loadReviewRules(rulesDir({ 'a.md': rule('name: a\npurpose: p\npaths: **/*.ts', '') })), /no text/);
  const [ok] = loadReviewRules(rulesDir({ 'a.md': rule('name: a\npurpose: p\npaths: **/*.ts, **/*.js\ncontent: fetch\\(') }));
  assert.deepEqual(ok!.paths, ['**/*.ts', '**/*.js']);
  assert.ok(ok!.content?.test('await FETCH(url)'));
});

// ---- rendering ----

test('rules: a review carries the focused rules for its files in the system prompt, never the others', async () => {
  const { run, calls } = recorder();
  const diff = collectDiff([file('src/parse.ts', ['const first = rows[0].name;'])]);
  await reviewDiff(CRED, MODEL, { title: 't', body: '', diff }, run);
  const [{ system, user }] = calls as [{ system: string; user: string }];
  assert.match(system, /^FOCUS RULES \(quellbot's checklists for the kinds of files in this review\):$/m);
  assert.match(system, /^TypeScript and JavaScript:$/m);
  assert.doesNotMatch(system, /Concurrency \(Go, Java and Rust\)/);
  assert.doesNotMatch(system, /SQL migrations:/);
  // quellbot's rules are its own words: they are not in the user message, and not fenced.
  assert.doesNotMatch(user, /FOCUS RULES|TypeScript and JavaScript:/);
});

test('rules: a review with no matching file has no focused rules at all', async () => {
  const { run, calls } = recorder();
  await reviewDiff(CRED, MODEL, { title: 't', body: '', diff: collectDiff([file('README.md', ['# Title'])]) }, run);
  assert.doesNotMatch(calls[0]!.system, /^FOCUS RULES/m);
  assert.match(calls[0]!.system, /5\. Nits: only when they materially help; skip trivial taste\.\n\nHow to make this the best review/);
});

test('rules: each part of a large review gets only the rules for the files in that part', async () => {
  const big = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} ${'x'.repeat(80)}`);
  const diff = collectDiff([file('pkg/worker/pool.go', big(200)), file('web/src/view.ts', big(200))]);
  const { run, calls } = recorder();
  await reviewDiff(CRED, MODEL, { title: 't', body: '', diff }, run, {
    rules: [
      { paths: ['pkg/**'], instructions: 'GO-RULE: every goroutine takes a context.' },
      { paths: ['web/**'], instructions: 'WEB-RULE: no inline styles.' },
    ],
  });
  const parts = calls.filter((c) => c.user.includes('Unified diff (part'));
  assert.equal(parts.length, 2, 'expected the two files in separate parts');
  const goPart = parts.find((c) => c.user.includes('pkg/worker/pool.go'))!;
  const webPart = parts.find((c) => c.user.includes('web/src/view.ts'))!;
  assert.match(goPart.system, /Concurrency \(Go, Java and Rust\)/);
  assert.doesNotMatch(goPart.system, /TypeScript and JavaScript:/);
  assert.match(webPart.system, /TypeScript and JavaScript:/);
  assert.doesNotMatch(webPart.system, /Concurrency \(Go, Java and Rust\)/);
  assert.ok(goPart.user.includes('GO-RULE') && !goPart.user.includes('WEB-RULE'));
  assert.ok(webPart.user.includes('WEB-RULE') && !webPart.user.includes('GO-RULE'));
});

test("rules: a repository's matching rules are fenced as repository config under quellbot's heading", async () => {
  const { run, calls } = recorder();
  const diff = collectDiff([file('src/api/users.ts', ['export const handler = () => {};'])]);
  await reviewDiff(CRED, MODEL, { title: 't', body: '', diff }, run, {
    rules: [
      { paths: ['src/api/**'], instructions: 'Every handler validates its input.' },
      { paths: ['**/*.sql'], instructions: 'Migrations must be reversible.' },
    ],
  });
  const { system, user } = calls[0]!;
  const { fences } = auditFences(user);
  const rules = fences.filter((f) => f.kind === 'review_rules');
  assert.equal(rules.length, 1);
  assert.equal(rules[0]!.source, 'repo');
  assert.equal(rules[0]!.body, 'Paths: src/api/**\nEvery handler validates its input.');
  assert.ok(
    user.includes(
      `REPOSITORY REVIEW RULES (from the repository's quellbot.yml, for the files in this review):\n<untrusted kind="review_rules"`,
    ),
  );
  // The repository's text never reaches the system prompt.
  assert.ok(!system.includes('Every handler validates its input.'));
  // With no matching rule there is no section at all.
  const quiet = recorder();
  await reviewDiff(CRED, MODEL, { title: 't', body: '', diff }, quiet.run, {
    rules: [{ paths: ['**/*.sql'], instructions: 'Migrations must be reversible.' }],
  });
  assert.ok(!quiet.calls[0]!.user.includes('REPOSITORY REVIEW RULES'));
});

// ---- quellbot.yml ----

test('config: review.rules parses a list of paths and instructions', () => {
  const r = validateConfig({
    version: 1,
    review: { rules: [{ paths: ['src/api/**', '**/*.sql'], instructions: 'Check input validation.' }] },
  });
  assert.ok(r.ok);
  assert.deepEqual(r.config.review.rules, [{ paths: ['src/api/**', '**/*.sql'], instructions: 'Check input validation.' }]);
});

test('config: a malformed review rule is refused with its path', () => {
  const bad = (rules: unknown) => {
    const r = validateConfig({ version: 1, review: { rules } });
    assert.ok(!r.ok, JSON.stringify(rules));
    return r.error.path;
  };
  assert.equal(bad('src/**'), 'review.rules');
  assert.equal(bad(Array.from({ length: 21 }, () => ({ paths: ['a'], instructions: 'b' }))), 'review.rules');
  assert.equal(bad(['src/**']), 'review.rules[0]');
  assert.equal(bad([{ paths: [], instructions: 'b' }]), 'review.rules[0].paths');
  assert.equal(bad([{ paths: 'src/**', instructions: 'b' }]), 'review.rules[0].paths');
  assert.equal(bad([{ paths: ['a', 7], instructions: 'b' }]), 'review.rules[0].paths');
  assert.equal(bad([{ paths: ['x'.repeat(301)], instructions: 'b' }]), 'review.rules[0].paths');
  assert.equal(bad([{ paths: ['a'] }]), 'review.rules[0].instructions');
  assert.equal(bad([{ paths: ['a'], instructions: '  ' }]), 'review.rules[0].instructions');
  assert.equal(bad([{ paths: ['a'], instructions: 'x'.repeat(1001) }]), 'review.rules[0].instructions');
  assert.equal(
    bad([
      { paths: ['a'], instructions: 'b' },
      { paths: ['a'], instructions: 'b', severity: 'blocker' },
    ]),
    'review.rules[1].severity',
  );
});

// ---- the feature: where the rules are read from ----

/** A repository whose quellbot.yml differs by branch. */
class BranchConfigGitHub extends FakeRepoGitHub {
  private readonly configs: Record<string, unknown>;

  constructor(configs: Record<string, unknown>, base: string) {
    super({
      files: [file('src/api/users.ts', ['export const handler = () => {};'])],
      pr: {
        additions: 1,
        deletions: 0,
        changed_files: 1,
        title: 'Add handler',
        body: null,
        head: { ref: 'feature', sha: 'h'.repeat(40) },
        base: { ref: base },
        user: { login: 'dev', type: 'User' },
      },
    });
    this.configs = configs;
  }
  // The base fake ignores its arguments, so this takes them as a rest list: (repoId, ref).
  override async fetchConfig(...args: unknown[]): Promise<unknown | null> {
    return this.configs[args[1] as string] ?? null;
  }
}

const ruleConfig = (instructions: string) => ({ version: 1, review: { rules: [{ paths: ['src/api/**'], instructions }] } });

async function reviewWith(github: FakeRepoGitHub): Promise<string> {
  const runners = new ScriptedRunners(() => ({ text: OK }));
  const w = featureWorld({ github, runners });
  const payload: WebhookPayload = {
    action: 'opened',
    repository: REPO,
    installation: INSTALLATION,
    pull_request: { number: 3, head: { ref: 'feature' }, user: { login: 'dev', type: 'User' } },
  };
  await createReviewFeature(w.deps).review(payload);
  const call = runners.prompts.find((p) => p.user.includes('Unified diff'));
  assert.ok(call, 'no review call');
  return call.user;
}

test("review: a repository's rules come from the default branch, not the pull request's base branch", async () => {
  const user = await reviewWith(
    new BranchConfigGitHub({ main: ruleConfig('DEFAULT-BRANCH-RULE'), release: ruleConfig('BASE-BRANCH-RULE') }, 'release'),
  );
  assert.ok(user.includes('DEFAULT-BRANCH-RULE'));
  assert.ok(!user.includes('BASE-BRANCH-RULE'));
});

test("review: a pull request into the default branch gets that branch's rules", async () => {
  const user = await reviewWith(new BranchConfigGitHub({ main: ruleConfig('MAIN-RULE') }, 'main'));
  assert.ok(user.includes('MAIN-RULE'));
  assert.equal(auditFences(user).fences.find((f) => f.kind === 'review_rules')?.source, 'repo');
});
