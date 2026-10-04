/**
 * The environment reference is generated from the settings definition, and
 * the definition covers exactly the variables the server reads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_PAGE_PATH, renderEnvironmentReference } from '../scripts/docs-environment.ts';
import { SETTING_GROUPS, SETTINGS } from '../src/config/settings.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/** Every variable name the server's code reads: `env['NAME']`, `set(env, 'NAME')` or `num('NAME', ...)`. */
function namesRead(): Set<string> {
  const names = new Set<string>();
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\benv\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) names.add(m[1]!);
    for (const m of text.matchAll(/\bnum\(['"]([A-Z][A-Z0-9_]+)['"]/g)) names.add(m[1]!);
    for (const m of text.matchAll(/\bset\(env, ['"]([A-Z][A-Z0-9_]+)['"]\)/g)) names.add(m[1]!);
  }
  return names;
}

test('docs: the environment reference matches the settings definition', () => {
  assert.equal(
    readFileSync(ENV_PAGE_PATH, 'utf8'),
    renderEnvironmentReference(),
    'docs/configure/environment.md is stale. Run `pnpm docs:environment` and commit the result.',
  );
});

test('settings: every variable the server reads is defined, and every definition is read', () => {
  const defined = new Set(SETTINGS.map((s) => s.name));
  const read = namesRead();
  assert.deepEqual([...read].filter((n) => !defined.has(n)).sort(), [], 'read but not defined in src/config/settings.ts');
  assert.deepEqual([...defined].filter((n) => !read.has(n)).sort(), [], 'defined but never read');
});

test('settings: only the entry files touch process.env', () => {
  // The server's entry, and the operator command's (quellbot doctor), which
  // reads the same environment through the same loader.
  const entries = [join('server', 'main.ts'), join('cli', 'quellbot.ts')];
  const offenders = sourceFiles(SRC).filter(
    (f) => !entries.some((e) => f.endsWith(e)) && /process\.env\b/.test(readFileSync(f, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '')),
  );
  assert.deepEqual(offenders, []);
});

test('settings: each is defined once, in a known group, and says what it does', () => {
  const names = SETTINGS.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, 'no setting is defined twice');
  const groups = new Set(SETTING_GROUPS.map((g) => g.id));
  for (const s of SETTINGS) {
    assert.ok(groups.has(s.group), `${s.name} is in a known group`);
    assert.ok(s.about.trim().endsWith('.'), `${s.name} has a description`);
  }
});
