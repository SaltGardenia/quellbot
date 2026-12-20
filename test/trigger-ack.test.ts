/**
 * What the control plane says on the issue before any machine exists.
 *
 * Both behaviours are about not looking broken while a Fly machine boots, so
 * what matters is that they land, that they land exactly once, and that failing
 * to land never takes the run down with them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acknowledgeRun, replyAlreadyRunning } from '../src/features/build/ack.ts';
import { MemoryRunStore } from '../src/adapters/memory/store.ts';
import { FixedClock } from './helpers.ts';

function poster() {
  const comments: string[] = [];
  return {
    comments,
    async createIssueComment(_n: number, body: string) {
      comments.push(body);
    },
  };
}

test('an accepted trigger is acknowledged as queued, and the comment id is kept', async () => {
  const calls: Array<{ commentId: number | null; status: string }> = [];
  const github = {
    async upsertProgressComment(_r: bigint, _i: number, commentId: number | null, view: { status: string }) {
      calls.push({ commentId, status: view.status });
      return 4242;
    },
  };
  const saved: Array<{ runId: string; commentId: number }> = [];
  const store = {
    async setProgressComment(runId: string, commentId: number) {
      saved.push({ runId, commentId });
    },
  };

  assert.equal(await acknowledgeRun(github, store, 100n, 7, 'run-1'), true);
  // Queued is what the author sees before anything has been built.
  assert.deepEqual(calls, [{ commentId: null, status: 'queued' }]);
  // Keeping the id is what makes the run edit this comment instead of adding one.
  assert.deepEqual(saved, [{ runId: 'run-1', commentId: 4242 }]);
});

test('an issue we cannot comment on does not stop the run', async () => {
  const github = {
    async upsertProgressComment(): Promise<number> {
      throw new Error('403 locked conversation');
    },
  };
  const store = new MemoryRunStore(new FixedClock(new Date('2026-09-06T00:00:00Z')));
  // Reported, not thrown: refusing the work because a comment failed would be
  // a far worse outcome than a run nobody was told about.
  assert.equal(await acknowledgeRun(github, store, 100n, 7, 'run-1'), false);
});

test('a coalesced trigger gets exactly one explanation, naming the console', async () => {
  const github = poster();
  assert.equal(await replyAlreadyRunning(github, 7, 'https://console.quellbot.dev'), true);
  assert.equal(github.comments.length, 1, 'one comment, not one per retry');
  assert.match(github.comments[0]!, /already working on this issue/i);
  assert.match(github.comments[0]!, /did not start a second run/i);
  assert.match(github.comments[0]!, /https:\/\/console\.quellbot\.dev\/app\/runs/);
});

test('failing to explain a coalesce does not throw either', async () => {
  const github = {
    async createIssueComment(): Promise<void> {
      throw new Error('502');
    },
  };
  assert.equal(await replyAlreadyRunning(github, 7, 'https://console.quellbot.dev'), false);
});
