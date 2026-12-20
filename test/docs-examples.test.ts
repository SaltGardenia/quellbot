/**
 * Every `.github/quellbot.yml` on the examples page is one a reader can copy:
 * it validates with the server's own validator, names only keys the schema
 * knows, avoids keys the code does not read yet or has retired, and its path rules block and
 * allow what the page says they do.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { validateConfig, type RepoConfig } from '../src/config/schema.ts';
import { runPolicyGate, type FileChange } from '../src/domain/policy.ts';

const PAGE = readFileSync(new URL('../docs/configure/examples.md', import.meta.url), 'utf8');

interface SchemaNode {
  description?: string;
  deprecated?: boolean;
  properties?: Record<string, SchemaNode>;
}
const SCHEMA = JSON.parse(readFileSync(new URL('../docs/schemas/quellbot-config.schema.json', import.meta.url), 'utf8')) as SchemaNode;

/** The text of every `yaml [.github/quellbot.yml]` block on the page, in order. */
function exampleFiles(): string[] {
  return [...PAGE.matchAll(/```yaml \[\.github\/quellbot\.yml\]\n([\s\S]*?)```/g)].map((m) => m[1]!);
}

/** Dotted paths of every key the document sets, down to the leaves. */
function keyPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keyPaths(v, prefix ? `${prefix}.${k}` : k));
}

function schemaNode(path: string): SchemaNode | undefined {
  let node: SchemaNode | undefined = SCHEMA;
  for (const key of path.split('.')) node = node?.properties?.[key];
  return node;
}

function config(text: string): RepoConfig {
  const result = validateConfig(parse(text));
  assert.ok(result.ok, result.ok ? '' : `${result.error.path}: ${result.error.message}`);
  assert.deepEqual(result.warnings, []);
  return result.config;
}

/** Whether the gate would let a one-line change to `path` through under this config. */
function gatePasses(cfg: RepoConfig, path: string): boolean {
  const change: FileChange = {
    path,
    additions: 1,
    deletions: 0,
    addedLines: ['x'],
    isBinary: false,
    newSize: 1,
    isSymlink: false,
    isSubmodule: false,
  };
  return runPolicyGate([change], {
    maxChangedFiles: cfg.paths.maxChangedFiles,
    maxChangedLines: cfg.paths.maxChangedLines,
    maxBinaryBytes: 200 * 1024,
    allowPaths: cfg.paths.allow,
    denyPaths: cfg.paths.deny,
  }).pass;
}

test('docs examples: the page has the four setups and the two short files', () => {
  assert.equal(exampleFiles().length, 6);
  for (const heading of ['## A small team', '## A monorepo', '## A strict security repository', '## A docs-only repository']) {
    assert.ok(PAGE.includes(`\n${heading}\n`), `missing section ${heading}`);
  }
});

test('docs examples: every file validates with no warnings, using only keys the schema knows', () => {
  for (const text of exampleFiles()) {
    config(text);
    for (const path of keyPaths(parse(text))) assert.ok(schemaNode(path), `${path} is not in the JSON Schema`);
  }
});

test('docs examples: no file relies on a key the code does not read yet', () => {
  for (const text of exampleFiles()) {
    for (const path of keyPaths(parse(text))) {
      // The schema marks each key the code does not act on yet.
      const description = schemaNode(path)?.description ?? '';
      assert.ok(!description.startsWith('Accepted and validated, but not read yet'), `${path} is not read yet`);
      assert.ok(!schemaNode(path)?.deprecated, `${path} is retired`);
    }
  }
});

test('docs examples: the path rules do what the page says', () => {
  const [smallTeam, monorepo, strict, docsOnly] = exampleFiles().map(config);

  assert.equal(smallTeam!.run.baseBranch, 'develop');
  assert.match(smallTeam!.issues.labeling.instructions, /used to work is a bug/);
  assert.ok(gatePasses(smallTeam!, 'src/api/users.ts'));
  assert.ok(!gatePasses(smallTeam!, 'db/migrations/0007_add_index.sql'));
  assert.ok(!gatePasses(smallTeam!, 'pnpm-lock.yaml'));

  assert.equal(monorepo!.run.timeoutMinutes, 30);
  assert.ok(gatePasses(monorepo!, 'packages/web/src/app.tsx'));
  assert.ok(gatePasses(monorepo!, 'packages/shared/src/format.ts'));
  assert.ok(!gatePasses(monorepo!, 'infra/terraform/main.tf'));
  assert.ok(!gatePasses(monorepo!, 'packages/web/generated/client.ts'));
  assert.ok(!gatePasses(monorepo!, 'packages/api/src/billing/invoice.ts'));

  assert.equal(strict!.paths.maxChangedFiles, 8);
  assert.equal(strict!.review.profile, 'assertive');
  assert.equal(strict!.run.modelTier, 'opus');
  assert.ok(gatePasses(strict!, 'src/users/profile.ts'));
  assert.ok(!gatePasses(strict!, 'src/crypto/hash.ts'));
  assert.ok(!gatePasses(strict!, 'src/auth/session/store.ts'));
  assert.ok(!gatePasses(strict!, 'config/production/app.yml'));

  assert.equal(docsOnly!.review.profile, 'chill');
  assert.equal(docsOnly!.comments.verbosity, 'quiet');
  assert.ok(gatePasses(docsOnly!, 'README.md'));
  assert.ok(gatePasses(docsOnly!, 'docs/guide/intro.md'));
  assert.ok(!gatePasses(docsOnly!, 'src/index.ts'));
  assert.ok(!gatePasses(docsOnly!, 'docs/.vitepress/config.mts'));
  assert.ok(!gatePasses(docsOnly!, 'docs/images/logo.png'));

  // Whatever an example allows, the protected paths stay protected.
  for (const cfg of [smallTeam!, monorepo!, strict!, docsOnly!]) assert.ok(!gatePasses(cfg, '.github/workflows/ci.yml'));
});
