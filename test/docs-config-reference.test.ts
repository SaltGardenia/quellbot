import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PAGE_PATH, defaultAt, readSchema, renderConfigReference, schemaLeaves } from '../scripts/docs-config-reference.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';

test('docs: the quellbot.yml reference page matches its sources', () => {
  const committed = readFileSync(PAGE_PATH, 'utf8');
  assert.equal(
    committed,
    renderConfigReference(),
    'docs/configure/quellbot-yml.md is stale. Run `pnpm docs:config-reference` and commit the result.',
  );
});

/** Dotted paths of every leaf value in DEFAULT_CONFIG. */
function configLeaves(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([k, v]) => configLeaves(v, prefix ? `${prefix}.${k}` : k));
}

test('docs: the JSON Schema documents every setting the server has, and no more', () => {
  const schema = readSchema();
  const current = schemaLeaves(schema)
    .filter(([, n]) => !n.deprecated)
    .map(([p]) => p)
    .sort();
  // run.budgetCents is still parsed for old files, but the schema marks it retired.
  const server = configLeaves(DEFAULT_CONFIG)
    .filter((p) => p !== 'run.budgetCents')
    .sort();
  assert.deepEqual(current, server);
});

test('docs: every default and constant in the JSON Schema is the value the server uses', () => {
  for (const [path, node] of schemaLeaves(readSchema())) {
    if (node.deprecated) continue;
    if (node.const !== undefined) assert.deepEqual(node.const, defaultAt(path), `constant of ${path}`);
    if (node.default !== undefined) assert.deepEqual(node.default, defaultAt(path), `default of ${path}`);
  }
});

test('docs: the reference shows each setting with its default', () => {
  const page = renderConfigReference();
  assert.match(page, /^### `issues\.labeling\.enabled`$/m);
  assert.match(page, /### `run\.modelTier`\n\n<div class="qb-key">.*<b>Default<\/b>not set/);
  assert.match(page, /### `run\.timeoutMinutes`\n\n<div class="qb-key">.*<b>Default<\/b><code>15<\/code>.*<b>Limits<\/b>2 to 30/);
  assert.match(page, /### `trigger\.label` <Badge type="warning" text="deprecated" \/>/);
});

test('docs: the reference states once how the file and the console share a setting', () => {
  const page = renderConfigReference();
  assert.equal(page.match(/^## The file and the console$/gm)?.length, 1);
  assert.match(page, /the file on the default branch wins for its repository, and the console sets the default/);
});
