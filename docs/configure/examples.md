# Examples

Complete `.github/quellbot.yml` files for four common setups, ready to copy: a small product team, a monorepo, a repository with strict security needs, and a docs-only repository. Each one comes with the console settings that go with it, because some choices (the slugs, auto-build, the lane) live in the console rather than in the file.

Every file on this page is checked by a test (`test/docs-examples.test.ts`) against the same validator the server uses, so what you copy is valid. Every key is explained in the [quellbot.yml reference](/configure/quellbot-yml).

## What goes where

```mermaid
flowchart TB
  subgraph console["Console (per account, override per repository)"]
    c1["Slug triggers and slugs"]
    c2["Auto-build"]
    c3["Lane, model, effort"]
    c4["Review, CI triage, labels on or off"]
    c5["Monthly cap"]
  end
  subgraph file[".github/quellbot.yml (per repository, in git)"]
    f1["run: baseBranch, timeoutMinutes,<br/>modelTier"]
    f2["paths: allow, deny, size limits"]
    f3["review: profile, ignore,<br/>instructions, rules, verdicts"]
    f4["issues.labeling: enabled, instructions"]
    f5["comments: verbosity"]
    f6["verify: setupCommands,<br/>testCommands"]
  end
  console --> q["quellbot"]
  file --> q
  class file accent
```

The file is read from the **default branch** when a build starts or an issue is labelled, and from the pull request's **base branch** for a review (except `review.rules` and `review.allowAnyCommenter`, which always come from the default branch), so a change to it takes effect once it is merged. Where the file and the console can both make a choice (`run.modelTier` and `issues.labeling.enabled`), the file wins for its repository and the console sets the default: see [The file and the console](/configure/quellbot-yml#the-file-and-the-console). The keys marked deprecated in the reference are ignored with a warning; the examples leave them out. See [Known limitations](/understand/limitations#retired-quellbot-yml-keys).

## How path globs match

`paths.allow`, `paths.deny` and `review.ignore` are lists of globs, matched against the whole path from the repository root:

| Pattern | Matches | Does not match |
| --- | --- | --- |
| `*` | any run of characters except `/`: `*.md` matches `README.md` | `docs/intro.md` |
| `**` | any run of characters including `/`: `docs/**` matches `docs/a/b.md` | `docs` itself |
| `**/` at the start | any depth, including none: `**/*.md` matches `README.md` and `docs/a/b.md` | |
| `?` | exactly one character except `/` | |

There is no brace expansion: `*.{ts,tsx}` is matched literally, so write two entries. An empty `paths.allow` means "everything not denied". The built-in protected paths (workflows, CODEOWNERS and the rest) are denied whatever you write.

## A small team

A product repository with a handful of engineers. quellbot builds small fixes straight from a `fix:` issue, and reviews every pull request. Pull requests target `develop`.

| Console | Setting |
| --- | --- |
| Triggers, Slug triggers on new issues | On, slugs `fix:` `quell:` |
| Triggers, Auto-build | On |
| Connections, Model lane | Claude, the default model |
| Usage & budget, Monthly cap | Your team's figure, plus a spend limit at the provider |

```yaml [.github/quellbot.yml]
version: 1

run:
  baseBranch: develop          # open pull requests against develop, not main
  timeoutMinutes: 20           # stop the runner after 20 minutes

verify:
  setupCommands:
    - "npm ci"                 # before the agent starts
  testCommands:
    - "npm test"               # the agent runs these, then the runner again
    - "npm run lint"

paths:
  deny:
    - "db/migrations/**"       # schema changes stay with people
    - "**/*.lock"
    - "pnpm-lock.yaml"
  maxChangedFiles: 15
  maxChangedLines: 600

review:
  profile: default
  ignore:
    - "pnpm-lock.yaml"
    - "**/__snapshots__/**"
    - "public/**"
  instructions: |
    We care most about error handling at the API boundary and about tests.
    A bug fix without a test that fails before the fix is a blocker.
    Prefer the helpers in src/lib over new utility functions.

issues:
  labeling:
    instructions: |
      A report of something that used to work is a bug, not a question.
      Feature requests from customers are enhancements.
```

What this does:

- Builds start from `develop` and their pull requests target it. The plan is still written from the default branch's code.
- Each build installs the dependencies with `npm ci` before the agent starts, the agent runs `npm test` and `npm run lint`, and the runner runs both again on its change: the pull request says whether they passed. The install can reach only the package registries in `SANDBOX_EGRESS_REGISTRIES`.
- A build that touches a migration or a lockfile is **Blocked by policy**, and so is one over 15 files or 600 changed lines. Small fixes go through; big ones are a sign the issue should be split.
- Reviews skip the lockfile, snapshots and static assets, and follow your three house rules.
- New issues are labelled with your two rules in mind. The labeller still only picks from its fixed set of labels.

## A monorepo

Several packages in one repository. quellbot may build in the application packages and their tests, never in shared infrastructure, and reviews ignore generated code.

| Console | Setting |
| --- | --- |
| Triggers, Auto-build | Off, so a maintainer reads each plan and replies `/build` |
| Repositories, Configure | Lane and model for this repository, if it differs from the account |

```yaml [.github/quellbot.yml]
version: 1

run:
  timeoutMinutes: 30           # the maximum: installs take a while here

paths:
  allow:
    - "packages/web/**"
    - "packages/api/**"
    - "packages/shared/src/**"
    - "docs/**"
  deny:
    - "packages/*/generated/**"
    - "packages/api/src/billing/**"
  maxChangedFiles: 25
  maxChangedLines: 1500

review:
  profile: default
  ignore:
    - "pnpm-lock.yaml"
    - "packages/*/generated/**"
    - "**/*.snap"
  instructions: |
    Packages may only import each other through their public index.ts.
    Flag any import that reaches into another package's src/ directly.
    Changes to packages/shared affect every app: call out the callers.
  rules:
    - paths: ["packages/api/**"]
      instructions: Every route checks the caller's organisation before it reads or writes a record.
    - paths: ["packages/web/**/*.tsx"]
      instructions: Components fetch data through the hooks in packages/web/src/data, never with fetch directly.
```

What this does:

- A build may only change files under the four allowed trees. A change to `infra/`, `tools/` or the root config is **Blocked by policy** as outside the allow list.
- Generated code and the billing module are denied even inside an allowed package.
- Builds get the full 30 minutes, the most a run can have.
- Reviews skip generated files and snapshots, and watch the package boundaries. A review that touches the API package also checks organisation scoping, and one that touches web components checks how they fetch data; each rule is left out of reviews that do not touch its paths.

## A strict security repository

An authentication service, a payments library, anything where a wrong change is expensive. quellbot is a careful reviewer here, and builds only small, approved changes.

| Console | Setting |
| --- | --- |
| Triggers, Slug triggers on new issues | Off: nothing starts on its own, only `/build` |
| Triggers, Auto-build | Off |
| Runner | Fly.io, so each run gets its own VM |
| Credential | An API key with a provider spend limit, or a dedicated subscription |

```yaml [.github/quellbot.yml]
version: 1

run:
  timeoutMinutes: 15
  modelTier: opus              # plan and build on the larger Claude model

paths:
  allow:
    - "src/**"
    - "test/**"
  deny:
    - "src/crypto/**"
    - "src/auth/session/**"
    - "**/*.pem"
    - "**/*.key"
    - "config/production/**"
  maxChangedFiles: 8
  maxChangedLines: 300

review:
  profile: assertive
  verdicts: true
  instructions: |
    Treat any change to input validation, authorisation checks or token
    handling as security sensitive, and explain the risk in the finding.
    A new dependency is a blocker unless the description justifies it.
    Missing tests for a security fix are a blocker.
```

What this does:

- Only a maintainer's `/build` starts a build, after they have read the plan.
- Plans and builds run on Claude Opus, whatever model the console picks for the account, because the choice is written down where the team reviews it. Reviews keep the console's model. On the Codex lane `modelTier` does nothing.
- The crypto and session code, key files and production config cannot be changed by quellbot at all; review still reads them.
- A build may touch at most 8 files and 300 lines, so every pull request stays small enough to review line by line.
- Reviews are assertive: they surface minor improvements too, and request changes on a blocker.

::: warning What egress still allows
A runner reaches only its model provider, quellbot's callback URL and the package registries you allow, but an injected agent could still send code to an attacker's account on one of those. On a repository like this, enable quellbot only where issues and pull requests come from people you trust, and consider `SANDBOX_EGRESS_REGISTRIES=none`. See [Security model](/understand/security#known-limitations).
:::

## A docs-only repository

A documentation site, a handbook, a blog. quellbot fixes typos and broken links from issues, and gives light-touch reviews.

| Console | Setting |
| --- | --- |
| Triggers, Slug triggers on new issues | On, slugs `docs:` `fix:` |
| Triggers, CI failure triage | On, if the site build runs in Actions |
| Connections, Model lane | A smaller, cheaper model is usually enough |

```yaml [.github/quellbot.yml]
version: 1

run:
  timeoutMinutes: 10

paths:
  allow:
    - "**/*.md"
    - "**/*.mdx"
    - "docs/**"
  deny:
    - "docs/.vitepress/**"
    - "**/*.png"
    - "**/*.jpg"
  maxChangedFiles: 10
  maxChangedLines: 400

review:
  profile: chill
  ignore:
    - "**/*.png"
    - "**/*.jpg"
    - "**/*.svg"
  instructions: |
    Check that links and code samples are correct, and that headings
    follow sentence case. Do not comment on tone or word choice.

comments:
  verbosity: quiet             # no walkthrough, no extra re-review comment
```

What this does:

- A build may change Markdown anywhere and anything under `docs/`, but not the site's theme or config, and not images.
- Ten minutes is plenty for an edit with no install step.
- Reviews are chill: no nits, just real problems, and never on images.
- Review summaries are quiet: no per-file walkthrough, and a re-review updates the summary in place without a second comment. Every finding is still shown.

## The smallest file

Every key is optional except `version`. This is the defaults, written out:

```yaml [.github/quellbot.yml]
version: 1
```

## Turn reviews into plain comments

When branch protection counts approvals and quellbot's should not be one of them:

```yaml [.github/quellbot.yml]
version: 1
review:
  verdicts: false
```

::: check
1. Commit the file to the default branch.
2. Open a pull request: the review follows your `review` settings, for example by skipping a file in `review.ignore`.
3. Open a test issue that asks for a change outside `paths.allow`: the run ends **Blocked by policy**, and no `quellbot/` branch appears.
:::

::: trouble
**"Your `.github/quellbot.yml` is invalid, so I did not start a run."** The file does not validate, or is not valid YAML, and builds refuse to run on an invalid file. The comment names the first problem. Check each key against the [reference](/configure/quellbot-yml), or point your editor at the [JSON Schema](https://github.com/abdulmunimjemal/quellbot/blob/main/docs/schemas/quellbot-config.schema.json).

**Nothing in the file seems to apply.** Reviews ignore a file that does not validate and use the defaults, so check it against the reference. A change on a feature branch applies only once it is merged into the default branch (for builds) or the pull request's base branch (for reviews).

**A glob does not match what you expect.** Globs match the whole path from the repository root: `*.md` is only the root, `**/*.md` is every depth. There are no braces; list each extension.

**A build was blocked for a path you never listed.** It is on the built-in protected list (workflows, CODEOWNERS, `.gitmodules` and the rest), which no file can change.
:::
