# Per-repo config file

Each repository can tune quellbot's behavior with an optional
`.github/quellbot.yml`. It is validated against a schema on every run — an
invalid file **fails safe**: the run is refused with a comment pointing at the
error, never silently ignored.

If the file is absent, sensible defaults apply (merged with the deployment
defaults from [Configuration](/guide/configuration)).

## Example

```yaml
version: 1

trigger:
  label: fix-me            # the label that starts a run
  slugs: ["fix:"]          # auto-trigger when a new issue's title/body starts with one of these
  command: /fix            # the comment command (M4)
  allowAuthorTrigger: false # let non-write issue authors trigger via a slug

run:
  modelTier: opus          # sonnet | opus — overrides the deployment default
  budgetCents: 300         # per-run cap (API keys); clamped to the deployment cap
  timeoutMinutes: 15
  baseBranch: main         # defaults to the repo's default branch

verify:
  testCommands: ["npm test"]   # the agent runs these to verify its fix
  setupCommands: ["npm ci"]

paths:
  allow: ["src/**"]        # if set, the diff may only touch these
  deny: ["migrations/**"]  # additionally denied (the hard-deny list always applies)
  maxChangedFiles: 40
  maxChangedLines: 3000

comments:
  verbosity: normal        # quiet | normal | detailed
```

## Precedence

For any setting: **repo config → deployment default → built-in default.**

So `run.modelTier` here wins over `DEFAULT_MODEL_TIER` in the deployment env,
which wins over the built-in `sonnet`.

## The hard-deny list is not configurable

No matter what `paths` says, quellbot always refuses to change:

- `.github/workflows/**`, `.github/actions/**`, root `action.yml`/`action.yaml`
- `CODEOWNERS`, `FUNDING.yml`
- `.gitmodules`, `.git*` internals, and newly-introduced symlinks/submodules

This is enforced by the policy gate **and** by the App not holding the
`workflows` permission. See [Security](/guide/security).
