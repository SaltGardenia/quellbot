# Development setup

quellbot is plain TypeScript on Node, run directly with no build step, with two runtime dependencies and a test suite that needs no external services. This page gets a working checkout on your machine and shows the checks every pull request must pass.

## What you need

- **Node 24.** The code runs through Node's built-in TypeScript support (`--experimental-transform-types`), which Node 24 has. CI uses Node 24 too.
- **pnpm.** The repository has a `pnpm-lock.yaml`; `corepack enable` gives you the right pnpm.
- **git**, and a GitHub account to open pull requests from a fork.

Docker and a Postgres database are optional. You only need them for the Postgres integration test and for running a full server locally.

## Get the code

```sh
git clone https://github.com/abdulmunimjemal/quellbot.git
cd quellbot
corepack enable
pnpm install
```

## Run the checks

These are the same commands CI runs on every pull request.

```sh
pnpm test         # the whole test suite, no services needed
pnpm check        # the TypeScript type check
pnpm docs:build   # builds this site and fails on any broken link
```

The Postgres integration test is skipped unless `DATABASE_URL` points at a database:

```sh
DATABASE_URL=postgres://quellbot:quellbot@localhost:5433/quellbot pnpm migrate
DATABASE_URL=postgres://quellbot:quellbot@localhost:5433/quellbot node --experimental-transform-types --test test/pg.integration.test.ts
```

## Work on the docs

The docs are a VitePress site in `docs/`, versioned with the code, so a change that alters behaviour updates its page in the same pull request.

```sh
pnpm docs:dev     # live preview at http://localhost:5173
```

The [quellbot.yml reference](/configure/quellbot-yml) is generated from `src/config/schema.ts` and `docs/schemas/quellbot-config.schema.json`. Edit those, never the page, then regenerate it. A test fails if you forget.

```sh
pnpm docs:config-reference
```

Every guide ends with two boxes: how to check the steps worked, and what to do when they did not. Write them as containers:

```md
::: check
Open the console. The repository shows a green **Connected** badge.
:::

::: trouble
**The repository is not listed.** The GitHub App is not installed on it.
Install the App on the repository, then reload the page.
:::
```

In a troubleshooting box, start each paragraph with the symptom in bold, then say how to fix it. They render like this:

::: check
`pnpm test`, `pnpm check` and `pnpm docs:build` all finish without an error.
:::

::: trouble
**`--experimental-transform-types` is not a valid option.** Your Node is too old or too new. Switch to Node 24, for example with `npx -y node@24`, and run the command again.

**`pnpm docs:build` reports a dead link.** A link points at a page that does not exist. The build names the page with the broken link; fix the link or create the page.

**The reference test fails with "is stale".** You changed the config schema without regenerating the page. Run `pnpm docs:config-reference` and commit the result.
:::
