import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConventions } from '../src/features/shared/conventions.ts';

/** A repository with the given files; records which ref each read used. */
function repo(files: Record<string, string>) {
  const refs: (string | undefined)[] = [];
  return {
    refs,
    async getFileText(path: string, ref?: string) {
      refs.push(ref);
      return files[path] ?? null;
    },
  };
}

test('conventions: AGENTS.md wins over CLAUDE.md', async () => {
  const gh = repo({ 'AGENTS.md': 'agent rules', 'CLAUDE.md': 'Read AGENTS.md' });
  assert.equal(await loadConventions(gh), 'agent rules');
});

test('conventions: falls back to CLAUDE.md when there is no AGENTS.md', async () => {
  assert.equal(await loadConventions(repo({ 'CLAUDE.md': 'claude rules' })), 'claude rules');
});

test('conventions: a blank AGENTS.md does not hide CLAUDE.md', async () => {
  assert.equal(await loadConventions(repo({ 'AGENTS.md': '  \n', 'CLAUDE.md': 'claude rules' })), 'claude rules');
});

test('conventions: undefined when the repository has neither file', async () => {
  assert.equal(await loadConventions(repo({ 'README.md': 'hi' })), undefined);
});

test('conventions: reads at the ref it is given', async () => {
  const gh = repo({ 'CLAUDE.md': 'x' });
  await loadConventions(gh, 'main');
  assert.deepEqual(gh.refs, ['main', 'main']);
});
