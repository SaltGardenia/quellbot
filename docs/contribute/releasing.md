# Releasing

How a quellbot release is cut: the version is computed from the commit history, the changelog is written by a workflow, the release lands through a pull request like any other change, and the tag and GitHub Release follow automatically. This page is for maintainers, and for anyone who wants to know what a version number means.

## The flow

```mermaid
sequenceDiagram
  autonumber
  actor M as Maintainer
  participant WF as Release workflow
  participant PR as Release PR
  participant CI as CI and quellbot review
  participant Main as main
  participant GH as Tag and GitHub Release

  M->>WF: Run workflow (bump: auto)
  WF->>WF: read commit subjects since the last tag,<br/>pick the next version
  WF->>PR: bump package.json, prepend CHANGELOG,<br/>open "chore(release): vX.Y.Z"
  WF->>CI: dispatch CI on the release branch
  CI-->>PR: checks and review
  M->>Main: squash-merge the release PR
  Main->>WF: push with subject "chore(release): vX.Y.Z"
  WF->>GH: create tag vX.Y.Z
  WF->>GH: create the GitHub Release from<br/>the CHANGELOG section
  opt deploys enabled
    WF->>GH: open the deploy-approval issue
  end
```

The release has two halves so that `main`'s branch protection holds: nothing is pushed to `main` except through a reviewed pull request.

## 1. Open the release pull request

On GitHub, open **Actions, Release, Run workflow**, and choose the bump:

| Bump | Next version from `v0.9.0` | When |
| --- | --- | --- |
| `auto` (default) | Read from the commits | Almost always. |
| `patch` | `v0.9.1` | Only fixes and chores since the last tag. |
| `minor` | `v0.10.0` | Force a minor release. |
| `major` | `v1.0.0` | Force a major release, such as 1.0. |

With `auto`, the workflow reads every commit subject since the last `v*` tag:

- any subject with `!` after its type (`feat!:`, `fix(api)!:`), or a `BREAKING CHANGE:` line in a body, is a **major** bump;
- otherwise any `feat:` is a **minor** bump;
- otherwise it is a **patch**.

Before 1.0 a breaking change bumps the minor version instead of the major, as semantic versioning allows. This is why commit subjects must follow the conventional style: they are the input to the version number.

The workflow then bumps `version` in `package.json`, prepends a section to `CHANGELOG.md`, pushes a `release/vX.Y.Z` branch, and opens a pull request titled `chore(release): vX.Y.Z` with the `release` label. A pull request opened by the workflow's own token gets no CI run of its own, so the workflow dispatches CI on the branch, and the required check lands on the same commit.

## 2. Review it

The release pull request is reviewed like any other: CI runs, quellbot reviews it, and a maintainer reads the changelog. Fix wording in `CHANGELOG.md` on the release branch if a subject reads badly; do not change the version.

## 3. Merge it

Squash-merge it, keeping the title `chore(release): vX.Y.Z` as the commit subject. The push to `main` runs the tag job, which:

1. checks that the version in the subject matches `package.json`;
2. creates the annotated tag `vX.Y.Z`;
3. creates the GitHub Release `vX.Y.Z`, with that version's section of `CHANGELOG.md` as its notes;
4. when deploys are enabled, opens the deploy-approval issue.

Each step is idempotent, so re-running the job after a transient failure finishes whatever is missing.

## The changelog

`CHANGELOG.md` is written by the workflow, newest first, one section per version, grouped by the conventional type of each subject. A section looks like this:

```md [CHANGELOG.md]
## v0.10.0 (2026-10-12)

### Features
- hold every model call at the monthly cap ([#223](https://github.com/abdulmunimjemal/quellbot/pull/223))

### Fixes
- repair malformed model JSON and re-ask once before giving up ([#219](https://github.com/abdulmunimjemal/quellbot/pull/219))

### Site and docs
- ...

### CI and tooling
- ...
```

| Section | Subjects |
| --- | --- |
| Features | `feat:` and `feat(scope):` |
| Fixes | `fix:` and `fix(scope):` |
| Site and docs | `docs:`, `site:`, and `feat` or `fix` scoped to `web`, `docs` or `site` |
| CI and tooling | `ci:`, `build:`, `chore:` |
| Other changes | `refactor:`, `perf:`, `test:`, `style:`, and anything not in the conventional form |

The type prefix is dropped and the `(#123)` that a squash merge appends becomes a link. So the best changelog entry is a good pull request title: imperative, lower case, saying what changed for the user. Do not edit past sections by hand. `.github/release.yml` only shapes the notes of a release someone creates by hand in the GitHub UI.

## The sandbox image

The runner image in `sandbox/` is built and published by its own workflow, `.github/workflows/sandbox-image.yml`, not by the release:

| Event | What happens |
| --- | --- |
| A pull request that touches `sandbox/**` | The image is built, not pushed, so a broken pin or build step shows before merge. |
| A push to `main` that touches `sandbox/**` | The image is built and pushed to `ghcr.io/<owner>/quellbot-sandbox` as `:latest` and `:<commit sha>`. |
| **Run workflow** | The same, on demand. |

The package is public, so any Fly account can pull it with no registry credential. The base image is pinned by digest (Dependabot proposes updates) and both agent CLIs are pinned by version in `sandbox/Dockerfile`; to bump a CLI, change its `ARG` default.

The server and the sandbox speak one protocol, and an image older than the server cannot hand back a fix. Images are tagged by commit, not by release, so a deployment that pins an image should pin the `:<sha>` of the commit its release was cut from, or a later one with no protocol change.

## Deploying

Merging and releasing never deploy anything by themselves. The project's own instance is deployed by an opt-in workflow (`.github/workflows/deploy.yml`) that does nothing unless the repository variable `DEPLOY_ENABLED` is `true`, so forks are skipped. When it is on, publishing a release opens an issue titled "Deploy vX.Y.Z to production?", and the approver (`DEPLOY_APPROVER`, or the repository owner) comments **approve** to deploy that tag to Fly, or **reject** to close it. **Run workflow** with a tag redeploys or rolls back. The image is built with `APP_VERSION` set to the tag, which `/healthz` reports.

Self-hosters upgrade their own instances; see [Upgrading](/deploy/upgrading).

## Checklist

- [ ] `main` is green, and nothing half-finished has merged since the last release.
- [ ] Run **Release** with `bump: auto`, unless you mean a specific bump.
- [ ] Read the release pull request's changelog; fix wording on the release branch only.
- [ ] CI and the review pass; squash-merge with the title unchanged.
- [ ] The tag and the GitHub Release exist, and the release notes match the changelog section.
- [ ] If `sandbox/` changed, the sandbox image workflow for that commit succeeded.

::: check
`git fetch --tags && git describe --tags --abbrev=0` prints the new tag, the release page shows its notes, and `curl https://<instance>/healthz` reports the new `version` once it is deployed.
:::

::: trouble
**"no commits since vX.Y.Z".** Nothing has merged since the last tag. There is nothing to release.

**"tag vX.Y.Z already exists".** The computed version was released already, usually from a re-run. Choose a bump explicitly.

**The tag job fails with "package.json is A but the commit says B".** The merge commit's subject was edited, or `package.json` changed on the release branch. Fix the mismatch in a follow-up release pull request.

**The release pull request has no CI status.** The dispatch did not run. Run the CI workflow on the `release/vX.Y.Z` branch by hand.

**The deploy step fails with "this repository belongs to an organization, which cannot approve a deploy".** Set the `DEPLOY_APPROVER` repository variable to a person's GitHub login.
:::
