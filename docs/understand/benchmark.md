# Review benchmark

How good is quellbot's pull-request review? This page reports a first measurement on a public benchmark, explains how it was made and where the method differs from the official one, and shows how to reproduce it.

The short version: on 20 pull requests from AACR-Bench v1, quellbot's reviewer scored an F1 of 23.6% to 27.1% across three comparable runs, with precision of 39% to 44% and recall of 17% to 20%. The sample is small and we chose the judge model ourselves, so treat this as a first reading. A later pair of runs, back to back, scored 37.6% without the focused review rules and 44.5% with them. The model and the judge had changed by then, so those two compare with each other and not with the first three (see [Results](#results)).

::: warning These are v1 scores
AACR-Bench is now at v2.1, a smaller and re-checked set: 148 pull requests and 863 reference comments, where v1 has 200 and 1,505. Alibaba's [current results table](https://github.com/alibaba/open-code-review#benchmark) uses v2.1 and starts at an F1 of 33.82% (read on 20 December 2026). quellbot has not been run on v2.1, so no number on this page can be compared with that table.
:::

## The benchmark

[AACR-Bench](https://github.com/alibaba/aacr-bench) is a code-review benchmark published by Alibaba ([paper](https://arxiv.org/abs/2601.19494), [dataset](https://huggingface.co/datasets/Alibaba-Aone/aacr-bench)). We used its first version, v1, which has 200 real pull requests from 50 open-source projects in 10 languages (C, C++, C#, Go, Java, JavaScript, PHP, Python, Rust, TypeScript). Each PR comes with review comments that senior engineers verified over several rounds: 1,505 of them are marked correct and form the ground truth. Each one has a file, a line range, a category (code defect, maintainability and readability, performance, security) and the context level it needs (the diff alone, the whole file, or the wider repository).

The dataset gives each PR as a GitHub URL plus two commits. The code under review is the change between them.

### How a review is scored

The official evaluator (`evaluation/judge.py` and `evaluate.py` in the AACR-Bench repository) matches each ground-truth comment against the reviewer's comments in four stages:

1. same file,
2. same side of the diff,
3. line ranges that overlap or are at most one line apart,
4. an LLM judge that answers "yes" when the two comments "express the same concern or suggestion".

A reviewer comment can satisfy at most one ground-truth comment. Then, over all PRs together:

- **Precision** = matched comments / comments the reviewer wrote
- **Recall** = matched comments / ground-truth comments
- **F1** = the harmonic mean of the two

Stopping after stage 3 gives the "line" precision and recall, which only check that the reviewer commented in the right place.

## What we ran

The harness is `scripts/bench/aacr.ts`. For each sampled PR it:

1. fetches the PR title and description, and the diff between the two commits (from their merge base, the same `base...head` range the official reviewers use) from the GitHub API;
2. rebuilds what the production review path hands the reviewer: the diff in the same framing, the linked issue if the description closes one, the repository's `AGENTS.md` or `CLAUDE.md`, and the full text of the changed files when the PR is small enough. It uses the production helpers for this (`collectDiff` in `src/features/shared/diff.ts` and `buildReviewExtras` in `src/features/review/context.ts`), so the reviewer's input matches what it gets on a real PR;
3. calls the real `reviewDiff` from `src/features/review/analyze.ts` with the real prompts from `prompts/`, so large PRs are split into parts and merged exactly as they are in production;
4. runs the model through the local `claude` CLI with the flags the sandbox uses for a review (JSON output, 12 turns, every tool denied, the review prompt appended to the system prompt), plus flags that keep the developer's own settings, MCP servers and `CLAUDE.md` files out of the call;
5. scores the findings with a TypeScript port of the official matching code (`scripts/bench/aacr-score.ts`, covered by `test/aacr-score.test.ts`), using the official judge prompt word for word and the official rule for reading its answer.

Each finding becomes one reviewer comment: its file, its line range (`line` to `endLine`), the right-hand side of the diff, and its note. A finding with no line is compared anywhere in its file, as the official code does. Before scoring, the harness checks each finding's position against the diff with the same code that runs before a review is posted (`src/features/review/positions.ts`): a finding on a diff line is kept, one off the diff is snapped to the line holding the code its note quotes, and one that cannot be placed becomes a file-level note, as it does in the summary comment. `--raw-positions` scores the lines exactly as the model gave them instead.

### The sample

20 of the 200 PRs, two per language, drawn at random within each language with seed 1. Together they carry 118 of the 1,505 ground-truth comments.

We ran the sample five times:

- **Claude Opus 4.6**, a model Alibaba had also published a v1 result for;
- **Claude Sonnet 5**, quellbot's default model;
- **Claude Sonnet 5** again, after the JSON repair and the position check described under Results;
- **Claude Sonnet 5** twice more, later and back to back, without and then with the focused review rules.

The judge was Claude Sonnet 5 in every run.

## Results

| Reviewer | Model | PRs | F1 | Precision | Recall | Line precision | Line recall | Avg time | Avg tokens (in / out) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| quellbot | Claude Opus 4.6 | 20 | **27.1%** | 44.2% (23/52) | 19.5% (23/118) | 53.8% | 23.7% | 86 s | 26K / 4K |
| quellbot | Claude Sonnet 5 | 20 | **25.8%** | 42.3% (22/52) | 18.6% (22/118) | 67.3% | 29.7% | 102 s | 80K / 11K |
| quellbot, after the JSON repair and position check | Claude Sonnet 5 | 20 | **23.6%** | 39.2% (20/51) | 16.9% (20/118) | 62.7% | 27.1% | 101 s | 81K / 11K |
| quellbot, later control run without the focused rules | Claude Sonnet 5 | 20 | **37.6%** | 42.1% (40/95) | 33.9% (40/118) | 51.6% | 41.5% | 36 s | 31K / 7K |
| quellbot, with the focused review rules | Claude Sonnet 5 | 20 | **44.5%** | 51.7% (46/89) | 39.0% (46/118) | 58.4% | 44.1% | 36 s | 31K / 7K |

The third row is the same Sonnet 5 sample run again after two fixes to the review path: model JSON is now repaired and re-asked once when it cannot be parsed, and every finding's position is checked against the diff before it is posted (and before it is scored). In that run no review failed; one reply came back as prose and the strict re-ask recovered it. The position check kept 39 findings, snapped none and moved 1 to the summary (a line outside the diff), and scoring the same findings at the lines the model gave (`--raw-positions`) produces exactly the same numbers. So the fixes did not move these scores: the drop from 22 to 20 matches is run-to-run variation, well inside the intervals below. What they change is that a malformed reply no longer costs a whole review, as it did for n8n #15057 in the Opus run.

The fourth and fifth rows measure the [focused review rules](/use/pr-review#review-rules), the short checklists a review gets for the kinds of files it covers. They were run back to back with the same `claude` CLI and the same judge: the fourth on the review path without the rules, the fifth with them. With the rules, precision rose from 42.1% to 51.7% and recall from 33.9% to 39.0%, an F1 of 44.5% against 37.6%. That gain is not yet evidence that the rules help, because it is no larger than the run-to-run variation of this sample. Pull requests in languages no language rule covers (C, C++, C#, PHP, Python) went from 21 to 23 matches, and those in languages that have one (TypeScript, JavaScript, Go, Java, Rust) from 19 to 23; single pull requests moved both ways (n8n #15057 from 2 matches to 5, elasticsearch #127697 from 3 to 1). By category, code defects stayed level (26 and 25 of 55), and the extra matches came from maintainability (6 to 11 of 45) and performance (4 to 7 of 12), which no rule is about. The rules did cut the findings a little, from 95 to 89, and no review failed in either run.

Both of these rows sit far above the first three, and most of that jump is not quellbot's doing. The CLI and the model behind `claude-sonnet-5` changed between the runs: an average review now takes 36 s and about 31K input tokens rather than about 100 s and 81K. The judge changed too: rescoring the third row's findings, unchanged, with the judge as it answered for the later runs (`--score-only` and an empty judge cache) gives 27 matches instead of 20, an F1 of 32.0% instead of 23.6%. Compare rows only when they were run together.

### Older published runs on v1

Alibaba published these in the Open Code Review README until 10 December 2026, when it moved to v2.1 ([the README before that change](https://github.com/alibaba/open-code-review/tree/9bfa7269#benchmark)). They cover all 200 pull requests with Alibaba's own judge, so they are background for the rows above and not a ranking against them.

| Reviewer | Model | PRs | F1 | Precision | Recall | Avg time | Avg tokens (in / out) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Open Code Review 1.3.1 | Claude Opus 4.6 | 200 | 25.1% | 33.9% (301/889) | 20.0% (301/1505) | 1 m 23 s | 375K / 10K |
| Open Code Review 1.8.7 | Qwen3.8-Max | 200 | 23.0% | 33.9% (262/774) | 17.4% (262/1505) | 5 m 14 s | 303K / 32K |
| Open Code Review 1.3.1 | Claude Opus 4.8 | 200 | 17.9% | 37.8% (176/465) | 11.7% (176/1505) | 1 m 6 s | 342K / 11K |
| Claude Code 2.1.169 | Claude Opus 4.8 | 200 | 14.1% | 15.9% (191/1200) | 12.7% (191/1505) | 5 m 38 s | 2,039K / 23K |
| Claude Code 2.1.169 | Claude Opus 4.6 | 200 | 11.6% | 7.2% (435/5980) | 28.9% (435/1505) | 13 m 6 s | 5,603K / 60K |

## How much to trust these numbers

Not much yet, for four reasons.

- **The sample is small.** A bootstrap over the 20 PRs gives these 95% intervals:

  | Model | F1 | Precision | Recall |
  | --- | --- | --- | --- |
  | Opus 4.6 | 19% to 34% | 36% to 55% | 13% to 27% |
  | Sonnet 5 | 17% to 34% | 26% to 58% | 13% to 26% |

  The two runs overlap each other, and they overlap several of the older published runs. One PR (lvgl #8689) carries 33 of the 118 ground-truth comments, so it moves the totals a lot.
- **The judge is different.** The official evaluator calls whatever OpenAI-compatible model you configure (temperature 0.7, thinking off) and Alibaba does not say which one it used. We used Claude Sonnet 5 through the CLI with the same prompt and the same answer parsing. A stricter or looser judge moves precision and recall together.
- **The reviewers see different inputs.** The official reviewers run as agents in a checkout of the repository and can read any file. quellbot's reviewer, by design, gets the diff and, for small PRs, the changed files in full, with no tools. That is the product as it runs today, so it is the right thing to measure, but it is not the same task.
- **Ground truth is incomplete.** Several "unmatched" quellbot findings are real bugs the annotators did not list (see below). Precision here is a lower bound on how often a finding is worth reading.

Other differences from the official method, all small: praise notes are left out (quellbot posts at most one, never on a line, and it is not an issue report; there were 4 in the Opus run and 1 in the Sonnet run); a review that fails counts as a review with no findings (one Opus review failed, see below); there is no CI section and no `quellbot.yml`, so the defaults apply; time is wall-clock per PR including the GitHub fetches, with three PRs running at once; input tokens count fresh, cache-read and cache-write tokens, as the official evaluator does for Claude, and include roughly 13K tokens of the CLI's own system prompt per call.

## Where the reviewer misses

Recall by the ground truth's own labels, Opus 4.6 run:

| Category | Found | Of |
| --- | --- | --- |
| Code defect | 15 | 55 |
| Security vulnerability | 2 | 6 |
| Maintainability and readability | 5 | 45 |
| Performance | 1 | 12 |

| Context needed | Found | Of |
| --- | --- | --- |
| The diff alone | 15 | 58 |
| The whole file | 7 | 44 |
| The wider repository | 1 | 16 |

The Sonnet 5 run looks the same: 14 of 55 defects, 4 of 6 security issues, 4 of 45 maintainability comments, 0 of 12 performance comments.

Three patterns stand out in the findings themselves.

1. **Maintainability and performance suggestions are mostly skipped, on purpose.** The review prompt asks for "a few decisive findings over many shallow ones" and to "skip trivial taste". The ground truth is full of exactly those suggestions, for example "change `edge_thresh_label` to a `const char*` pointer to avoid unnecessary copying" or "the checkpoint comment is overly verbose; restructure it using bullet points". quellbot finds 1 in 4 code defects but about 1 in 10 of these. This is the largest block of missed recall, and it is a deliberate trade-off: a noisier prompt would raise recall and lower precision, which is how a Claude Code run in the older table reached 29% recall at 7% precision.
2. **Unmatched findings are often real issues the ground truth does not list.** In facebook/react #33059 the reviewer flagged an `it.only(...)` left in the test file, which silently skips every other test in the file; it is there at the reviewed commit and is not in the ground truth. In openai/codex #3212 it flagged that `store` was removed from two test struct literals although the struct still has the field, a compile error; also not in the ground truth. Both count as false positives here. On the other side, a handful of genuine false positives are style nits the ground truth rightly ignores, such as "file does not end with a newline" three times in one lvgl PR.
3. **Right place, different framing.** In the Opus run, 8 ground-truth comments had a quellbot finding at the right lines that the judge did not accept as the same concern. In gofr-dev/gofr #1617 both the annotator and quellbot flagged the JetStream failure path in the connection retry loop (lines 83 to 91); the annotator framed it as "`connManager` is not reset, so `checkClient()` wrongly reports healthy" and quellbot as "the open NATS connection leaks", and the judge scored them as different issues. The gap between line precision and semantic precision (54% against 44% for Opus, 67% against 42% for Sonnet) is the size of this effect.

Two more observations:

- **Repository-level issues are mostly out of reach.** Only 1 of the 16 comments that need the wider repository was found by Opus 4.6, and 3 by Sonnet 5. quellbot's reviewer sees only the diff and, for small PRs, the changed files, so it cannot see a caller in another file.
- **One review failed outright.** On n8n-io/n8n #15057 (Opus 4.6) the model returned JSON with a raw control character inside a string, `JSON.parse` rejected it, and the review returned nothing. At the time, quellbot retried only when the reply had no JSON at all, not when the JSON was malformed, so in production this PR would have received a "could not reach the model" comment. The reviewer now repairs such replies (raw control characters in strings, trailing commas, code fences) and re-asks once, strictly, when a reply still cannot be used. All 12 of that PR's ground-truth comments count as missed in the Opus run; the Sonnet 5 review of the same PR succeeded.

## Reproduce it

You need Node 22 to 24, the `claude` CLI signed in, and read access to GitHub (`GITHUB_TOKEN`, or a signed-in `gh`). The run bills whatever account `claude` is signed in to: the 20-PR sample above cost about $5 at list prices per model for the reviews (as reported by the CLI), plus a few dozen short judge calls.

```bash
# the Opus 4.6 run
node scripts/bench/aacr.ts \
  --sample 20 --seed 1 --model claude-opus-4-6 --judge-model claude-sonnet-5 \
  --concurrency 3 --out ./aacr-opus-4-6

# the default model (Sonnet 5), same sample
node scripts/bench/aacr.ts --sample 20 --seed 1 --out ./aacr-sonnet-5
```

The v1 dataset is downloaded from Hugging Face on first use (or pass `--data dataset.json`). The results directory holds one JSON file per PR (findings, tokens, cost, time) and `summary.json` with every ground-truth comment and what it matched. Runs resume: a PR that already has a result file is not reviewed again, so if the CLI hits a usage limit the harness stops cleanly and a rerun picks up where it left off. `--score-only` rescores existing results, and the judge's answers are cached, so rescoring is free. `--prs <url>,<url>` reviews specific PRs, and `--sample 200` runs the whole benchmark.

The numbers vary from run to run, because the reviewer and the judge are both sampled models.
