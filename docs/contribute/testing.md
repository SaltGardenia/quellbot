# Testing

quellbot's tests use Node's own runner (`node:test` and `node:assert/strict`), need no network and no services, and run the real code against in-memory stores and fakes. This page shows how the suite is organised, the fakes you build a test from, and the rules a test must follow.

## Run the suite

```sh
pnpm test                               # every file under test/
node --test test/review-feature.test.ts # one file
node --test --test-name-pattern="re-review" test/review-feature.test.ts
pnpm test:watch                         # rerun on save
```

There is no build step: Node runs the TypeScript directly. Any Node from 22.18 works; CI uses 24.

## The rules

1. **Assert behaviour, never internals.** A test checks what the code does from the outside: the comment posted, the run's final state, the HTTP status, the row recorded. It never reaches into private fields, so a refactor that keeps the behaviour keeps the test green.
2. **A bug fix comes with a test that fails without the fix.**
3. **Never skip or delete a test to make a change pass.** Update it only when the behaviour it checks has deliberately changed, and say so in the pull request.
4. **No network.** GitHub, the runners, the model and mail are all fakes. The one test that talks to a real service, Postgres, is skipped unless you give it a database.
5. **Name a test for what it proves**, prefixed with its area: `review: a re-review resolves the addressed thread and approves`.

## How the suite is organised

```mermaid
flowchart TB
  subgraph pure["Pure logic: fastest, no fakes"]
    p1["policy.test.ts"]
    p2["domain.test.ts"]
    p3["fence.test.ts"]
    p4["model-json.test.ts"]
  end
  subgraph feat["Features: featureWorld"]
    f1["build-feature.test.ts"]
    f2["review-feature.test.ts"]
    f3["reply, ci-triage, labels,<br/>release-notes"]
  end
  subgraph proto["Runner protocol: real callbacks, scripted sandboxes"]
    r1["runner-protocol.test.ts"]
    r2["runner-docker.test.ts"]
    r3["fix-handback.test.ts"]
  end
  subgraph edge["HTTP edge and console"]
    h1["http-server.test.ts"]
    h2["console-*.test.ts"]
  end
  subgraph drift["Drift guards"]
    d1["prompts.test.ts"]
    d2["docs-*.test.ts"]
  end
  pg[("pg.integration.test.ts<br/>needs DATABASE_URL")]
  class feat accent
```

| Kind | Files | What they drive |
| --- | --- | --- |
| Pure logic | `policy`, `domain`, `fence`, `model-json`, `review-positions`, `trigger` | Functions in `src/domain/`, `src/prompts/`, `src/orchestrator/` with plain inputs. |
| Features | `*-feature.test.ts` | A whole feature from a webhook payload, through `featureWorld`. |
| End to end runs | `run-e2e`, `trigger-ack`, `waiting-pr-state` | `evaluateTrigger` and `executeRun` with a fake GitHub and a fake runner backend. |
| Runner protocol | `runner-protocol`, `runner-docker`, `runner-fly`, `fix-handback`, `docker-features` | The real `SandboxRunner` and callback routes, with a sandbox that is a script. |
| Sandbox scripts | `sandbox-limits`, `sandbox-commands` | Functions of `sandbox/entrypoint.sh` run in bash: the run reports, the wall clock, the repository's setup and test commands, and the hand-back. They need `bash`, `jq` and `git`, and the time-limit cases need GNU `timeout`; a test skips what its machine lacks. |
| HTTP and console | `http-server`, `webhook`, `webhook-routing`, `console-*`, `dashboard-ownership`, `session` | Real requests against a server on port 0, or console handlers with fake requests. |
| Prompts and injection | `prompts`, `injection` | Every prompt renders, matches its snapshot, and keeps hostile text fenced. |
| Docs drift | `docs-config-reference`, `docs-environment` | The generated reference pages match their sources. |
| Postgres | `pg.integration`, `migrate` | The real adapters and migrations. `pg.integration` needs a database. |

## Testing a feature with `featureWorld`

Every feature module is built from one deps object (`FeatureDeps` in `src/features/shared/deps.ts`). [`test/feature-world.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/test/feature-world.ts) fills it with in-memory stores, a fake GitHub and scripted runners, so a test calls the feature with a webhook payload and then asserts what it posted and recorded.

| Piece | What it is |
| --- | --- |
| `featureWorld(opts)` | Returns `{ deps, clock, store, activity, alerts, tenant, github, runners }`. Defaults: a Claude subscription credential, a connected Fly runner, a fixed clock (2026-09-15). |
| `ScriptedRunners` | Stands in for `Runners`. Its constructor takes a function that answers each prompt run, and optionally a `RunnerBackend` for the fix run. It records every prompt in `runners.prompts` and every fix run in `runners.fixRuns`. Pass a third argument `{ ok: false, reason: 'not_connected' }` for "no runner". |
| `FakeRepoGitHub` | From `test/helpers.ts`. Answers reads from the data you give it (`files`, `permissions`, `issue`, `rawConfig`, `threads`, `jobs`, `logs` and more) and records every write: `comments`, `reviews`, `replies`, `labelsAdded`, `resolvedThreads`, `prs`. `commentsOn(n)` gives the comment bodies on one issue or pull request. |
| `FakeRunner` | A `RunnerBackend` that returns the `RunResult` you give it. |
| `overCapWorld()` | A world on a metered API key whose account is already over its monthly cap. |
| `REPO`, `INSTALLATION` | The repository (`acme/app`) and installation every payload names. |
| `settle()` | Waits a tick, so fire-and-forget writes such as activity rows have landed. |
| `fakeOpenAiKeys()` | From `test/helpers.ts`. An OpenAI key in each format, built at run time. Build any realistic fake secret the same way: a key-shaped literal in a test file fails the repository's own secret scan (`.gitleaks.toml`). |

A complete feature test:

```ts [test/review-feature.test.ts]
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReviewFeature } from '../src/features/review/index.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';

const FILES = [
  { filename: 'src/a.ts', additions: 2, deletions: 0, status: 'added', patch: '@@ -0,0 +1,2 @@\n+const a = 1;\n+const b = 2;' },
];
const json = (v: unknown) => ({ text: JSON.stringify(v), costUsd: 0.05 });

test('review: posts inline findings, requests changes on a blocker, and records the review', async () => {
  const github = new FakeRepoGitHub({ files: FILES });
  const runners = new ScriptedRunners(() =>
    json({ summary: 'One real problem.', findings: [{ file: 'src/a.ts', line: 1, severity: 'blocker', note: 'a is never used' }] }),
  );
  const w = featureWorld({ github, runners });

  await createReviewFeature(w.deps).review({
    action: 'opened',
    repository: REPO,
    installation: INSTALLATION,
    pull_request: { number: 3, head: { ref: 'feature' }, user: { login: 'dev', type: 'User' } },
  });

  assert.equal(github.reviews[0]!.event, 'REQUEST_CHANGES');
  assert.deepEqual(github.reviews[0]!.comments.map((c) => [c.path, c.line]), [['src/a.ts', 1]]);
  assert.equal(github.commentsOn(3).length, 1); // the progress comment became the summary
  assert.equal((await w.activity.list('acme'))[0]!.costCents, 5);
});
```

Notice what it does not check: which helper parsed the JSON, how many times the comment was edited internally, what the prompt said word for word. Those can change; the review on GitHub must not.

To test a refusal, change one input and assert the absence of output. `build-feature.test.ts` does this for a user without write access: the fake's `permissions` map has no entry for the author, and the test asserts that no prompt ran, no comment was posted and no run was recorded.

## Testing the runner protocol

[`test/runner-harness.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/test/runner-harness.ts) starts the real runner callback routes on `127.0.0.1` port 0 (`callbackServer()`) and gives you a `ScriptedSandboxBackend` whose "sandbox" is a script that talks to those callbacks the way `sandbox/entrypoint.sh` does:

| Script | Behaves like |
| --- | --- |
| `answering(text, costUsd?)` | A prompt-mode sandbox: fetch `TASK_URL`, post the answer to `RESULT_URL`. |
| `handingBack(upload)` | A fix-mode sandbox: post the changed files (build them with `uploaded(path, text, mode?)`) or `{ outcome: 'no_fix' }`. |

Because Fly and Docker differ only in how a sandbox starts, the same protocol tests hold for both. The Docker backend has its own fake Engine API in [`test/fake-docker-engine.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/test/fake-docker-engine.ts), which records every request so a test can assert that a container is locked down (no privileges, all capabilities dropped, no mounts) and that secrets go only into its environment.

A few tests run the real `sandbox/entrypoint.sh` and are skipped when `bash`, `git`, `jq` or `curl` is missing; the SMTP tests that need a certificate are skipped without `openssl`.

## Testing prompts

[`test/prompts.test.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/test/prompts.test.ts) renders every prompt and compares it with its snapshot in `test/fixtures/prompts/`. A changed snapshot without a version bump fails, so no prompt changes by accident.

```sh
node --test test/prompts.test.ts                            # which prompts changed?
UPDATE_PROMPT_SNAPSHOTS=1 node --test test/prompts.test.ts  # after bumping their versions
```

[`test/injection.test.ts`](https://github.com/abdulmunimjemal/quellbot/blob/main/test/injection.test.ts) runs the hostile fixtures in `test/fixtures/injection/` (a forged closing fence, a fake `SYSTEM:` block, a fake maintainer comment, a fake `REVIEW INSTRUCTIONS` heading in a diff, a pull request description that forges quellbot's headings, a repository-config fence and tab or newline variants of the close tag) through each prompt builder, and uses `auditFences` from `test/fence-audit.ts` to assert that the hostile text sits inside a fence. A new prompt builder gets a case here. See [Writing prompts](/contribute/prompts).

## Testing the console

Console handlers are tested in two ways: `test/console-world.ts` sets up accounts, installations, runs and activity and renders a page with `get(world, login, path)`, and `test/dashboard-harness.ts` builds fake requests and responses for a single handler. Assert on the HTML a person sees (a heading, a row, an error message) and on the redirect or status, not on CSS classes.

## Postgres

The adapters in `src/adapters/postgres/` are tested against a real database by `test/pg.integration.test.ts`, which is skipped unless `DATABASE_URL` is set. CI runs it on every pull request with a Postgres service.

```sh
# once: give the bundled Postgres a password (it refuses to start without one)
echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)" >> .env
docker compose up -d postgres
export DATABASE_URL="postgres://quellbot:$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2)@localhost:5433/quellbot"
pnpm migrate
node --test test/pg.integration.test.ts
```

Use a database you do not mind losing: the test writes rows. [Development setup](/contribute/#a-local-database) has a variant on another port. The migration runner itself is tested without a database in `test/migrate.test.ts`, against a small fake database.

## When a test is hard to write

That is usually the code telling you something. If a feature needs a real network call to test, the call belongs behind a port in `src/ports/` with a fake beside it. If a test must reach into private state to see a result, the behaviour is not visible enough: make it visible (a comment, a log line, a recorded row) and assert that.

::: check
`pnpm test` passes, your new test fails when you revert your fix, and it still passes after you rename a private helper.
:::

::: trouble
**A feature test passes but asserts nothing happened.** The preamble probably returned early: the payload lacks `repository`, `installation` or the subject number, or the repository is disabled in the world's tenant. Start from `REPO` and `INSTALLATION`.

**"this test did not expect a fix run".** `ScriptedRunners` was built without a fix backend and the feature reached the build. Pass a `FakeRunner` as the second argument.

**An activity assertion sees nothing.** The write is fire-and-forget; `await settle()` before asserting.

**The prompt snapshot test fails after an unrelated change.** A partial you edited is included in that prompt. Bump the prompt's `version` and regenerate its snapshot.
:::
