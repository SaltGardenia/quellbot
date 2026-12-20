# Changelog

Releases up to v0.11.0 were made before this repository was public, so their
entries have no pull request links. Entries about the old marketing site and its
billing, both gone, are left out.

## v0.11.0 (2026-10-07)

### Features
- make the writing style a comments.style option, plain or natural
- match focused review rules to each file type and path
- run the repository's setup and test commands in the build sandbox

### Fixes
- install the server's dependencies from the lockfile with the pinned pnpm

### Site and docs
- generated console screenshots and looping feature clips

## v0.10.0 (2026-10-06)

### Features
- lock sandbox egress down to the hosts each run needs
- record which prompt version produced each run and comment
- enforce per-run limits in the runner and report usage, cost and stops
- render the build prompt on the control plane and send it over the task callback
- one-click GitHub App, a Docker Compose stack and a quellbot doctor command
- hold every model call at the monthly cap, and ask for write access before answering
- retire allowAuthorTrigger so only write access starts a run
- give runners a read-only token for one repository and gate before any branch moves
- check every inline finding's position against the diff
- one settings definition, and a loader that fails closed
- key settings to the installation and serve only allowed accounts
- a small levelled logger with built-in redaction
- run reviews, replies and CI triage on the Docker runner
- add a Docker runner that starts a throwaway container per run
- measure the PR reviewer on AACR-Bench
- fence untrusted text and apply one trust rule
- a branded docs theme, the full navigation, and a generated quellbot.yml reference
- an FAQ answer engines can quote, and llms-full.txt

### Fixes
- pin the SMTP host name check and correct the doc claims flagged in review
- validate saved model ids and efforts, and escape every value a page renders
- make every quellbot.yml key work or retire it
- re-review the whole pull request after a rebase instead of the base branch's commits
- say on the issue why a build was refused, and refuse an invalid quellbot.yml before planning
- check and run a Codex build on the Codex credential, not the Claude one
- catch OpenAI keys in the policy gate, the log redaction and the history scan
- render each policy reason as its rule and path on a blocked run
- repair malformed model JSON and re-ask once before giving up
- keep the repository env field multi-line so variables stay separate
- require --host and print it in every console command

### Site and docs
- development setup, code tour, testing, prompts, releasing and design decisions
- architecture, how a run works, security model, limitations, troubleshooting and examples
- rewrite the README as the front door
- a 15-minute quickstart and the deployment guides
- remove internal planning codes and stale comments
- describe running your own instance instead of the old hosted console
- write a guide for every model credential and the connect CLI
- write a guide for every feature
- a branded docs theme, the full navigation, and a generated quellbot.yml reference
- describe quellbot as self-hosted open-source software
- an FAQ answer engines can quote, and llms-full.txt

### CI and tooling
- publish server and sandbox images under the release tag, and deploy the matching sandbox
- bump the npm group across 1 directory with 3 updates
- turn off Vercel deployments for this repository
- run the control plane on one shared CPU and 512 MB
- bump mermaid from 11.16.1 to 11.17.2
- bump the actions group across 1 directory with 6 updates
- add lint, format and stricter compiler checks
- pin pnpm to 12.3.4
- add community files, issue forms and security scanning
- make deploy and backup workflows opt-in, drop private runbooks
- license quellbot under AGPL-3.0 with a trademark policy and a CLA
- move the marketing site to its own repo

### Other changes
- store settings behind a port with awaited writes
- break up src/shared and depend on ports, not adapters
- define one runner protocol and make Fly a sandbox backend
- move review, replies, CI triage, release notes and issue labels into feature modules
- move plan and build into a feature module
- split the server entry into a composition root, HTTP routes and webhook routing
- split the console into routes, views, components and asset files
- remove the SSH runner
- never run agents on the control plane
- trim email to optional alert mail, over SMTP or Resend
- one model catalog and a pinned, reproducible sandbox image
- remove the feedback inbox, the terms consent gate and account deletion
- move every prompt into a prompts directory
- one clean schema with numbered migrations
- remove the admin console and the ops page
- remove payments and billing plans

## v0.9.0 (2026-09-06)

### Fixes
- quiet the connect CLI, make ctrl+c work, unbreak two dead links
- generate the console screenshots, and drop the personal byline

### Site and docs
- generate the console screenshots, and drop the personal byline

### CI and tooling
- correct the npm page metadata

## v0.8.1 (2026-09-01)

### Fixes
- a purged account cannot use the session that outlived it

## v0.8.0 (2026-09-01)

### Features
- the accounts list becomes a table, and the Pulse columns stop wasting space

## v0.7.0 (2026-09-01)

### Features
- the accounts list and the per-account support view
- an operator console at /app/admin

## v0.6.0 (2026-08-31)

### Features
- feedback widget on every page, and the per-run cap stops being a setting

### Fixes
- untrack the node_modules symlink that broke CI
- restore-verify rebuilds the schema the dump carries
- pin the Postgres 17 client and retry a cold pooler connection

## v0.5.1 (2026-08-31)

### Fixes
- no dead space on Connections, one styled dropdown everywhere, nav badge hugs its count

## v0.5.0 (2026-08-30)

### Features
- paginated, searchable runs feed backed by account-scoped queries

## v0.4.1 (2026-08-29)

### CI and tooling
- remove invitations

## v0.4.0 (2026-08-29)

### Features
- new console screens: overview, run detail, repositories, connections, triggers, usage and setup

## v0.3.0 (2026-08-29)

### Features
- design-system primitives, shell, and icons from the Claude Design console

### CI and tooling
- grant actions:write so the release job can dispatch CI

## v0.2.0 (2026-08-29)

### Features
- Cloudflare-aware client IP and optional origin enforcement
- account soft delete, session expiry, runner-default reviews
- run stream home and run-first detail page
- transactional emails and a canonical host
- time budget follows the chosen effort
- one command per lane, designed for every case
- one-command connect, lane-correct models, DRY cleanup
- durable Codex auth (token rotation) + connect CLI
- review/CI/reply compute on the user's Fly runner (flag-gated)
- budget accounting soft cap + constitution v1.2.0 and 008 plan
- review verdicts, delta re-reviews, committable suggestions, Codex parity
- whole-dev-loop teammate (review, CI triage, replies) + Claude/Codex lanes
- account budget caps, health alerts + email
- auto-create sandbox app in the user's Fly + public image workflow
- token-only Fly onboarding + admin-only default runner
- require each account to bring its own Fly runner
- client-side theme toggle (no reload)
- convention-aware multi-lens review + sandbox fix discipline
- Claude PR review on newly opened pull requests
- live cached model catalog + account default & per-repo override
- per-account trigger defaults with enable/disable
- test typed credentials before saving; list installed repos
- console data provider (runs, spend, snapshots)
- rebuild the dashboard on the Claude Design system
- Fly.io control-plane Dockerfile + fly.toml
- read App private key from GITHUB_APP_PRIVATE_KEY
- rebuild as a multi-view app shell
- wire email, admins, install checks, and per-repo triggers
- modern onboarding with live tests, invites, and admin panel
- email invitations, admin roles, and per-repo triggers
- live connect-time checks for Claude and Fly credentials
- Resend transactional email + branded invite template
- select Postgres persistence via DATABASE_URL
- durable tenant store (Postgres write-through + boot hydrate)
- Postgres RunStore + GatewayTokenStore
- Postgres schema, idempotent migration runner, local compose
- let each account connect its own Fly.io
- quellbot logo (Codex-generated) wired into the docs
- resolve per-account/per-repo credential in the run path
- invitation-based GitHub OAuth sign-in and management UI
- multi-tenant store + credential resolution (repo > account > deployment)
- AES-256-GCM encryption for tenant secrets at rest
- live control panel at /ops
- select runner by RUNNER_BACKEND (fly | ssh | local)
- SSH runner (run the agent on a host you own)
- Fly Machines runner (ephemeral sandbox per run)
- cost-model-aware enforcement (metered vs subscription)
- Fly Machine image and entrypoint for isolated agent runs
- real model gateway with credential injection and metering
- live webhook auto-trigger via GitHub App installation tokens
- GitHub App JWT auth, local Claude runner, live run-once
- gh-cli GitHub client and real-repo dry-run
- zero-credential end-to-end demo
- runnable HTTP edge for webhook ingest
- webhook verification, routing, and env
- run lifecycle and GitHub rendering
- trigger evaluation
- in-memory run and gateway-token stores
- model cost metering and budget enforcement
- dependency-inversion interfaces
- repo config schema, validation, and caps
- crypto, redaction, and cost helpers
- per-run budget math
- deterministic diff policy gate
- slug-trigger detection and glob matcher
- run state machine with guarded transitions
- core types and typed error hierarchy

### Fixes
- close slow clients
- serve the root directory itself as the Vercel output
- address review comments on #50 and #51
- clamp the hero counter easing so it never shows a negative frame
- unbreak the Upgrade button and deep-link the whole buy flow
- mint a durable Fly token, not the CLI session token
- create the sandbox app from the review path too
- install CA certificates - why Codex reviews never returned
- run reviews in an empty directory, not the app tree
- stop putting CODEX_HOME in the system temp dir
- give the codex lane a real time budget (10 min)
- dynamic model lists + working Codex ChatGPT auth
- Repository scrollable view (#10)
- repo-page spacing + motion polish
- run-detail verdict + timeline, durable PR links, card wrapping
- strict per-tenant isolation for runs, spend, and budgets
- symmetric run-detail columns, full-width layout, richer stats
- constrain button SVG icons so they don't fill the button
- pin real base SHA so the remote compare/diff works

### Site and docs
- serve the root directory itself as the Vercel output
- clamp the hero counter easing so it never shows a negative frame
- centralized single-owner management (spec-driven design)
- /plan + /build issue commands (spec-driven design)
- match README and config schema to the current product
- vary the Run a fix example so it differs from the hero pillar
- align pillars stacking breakpoint with the hero (820 to 900)
- animate the security section and make the runner picker interactive
- standard docs layout for the how-to guide
- token-only Fly setup (org token via dashboard or CLI); refreshed screenshot
- Fly setup how-to + SaaS positioning
- clarify deployment env lives on the control-plane host, not in a repo
- VitePress documentation site
- real-user setup flow for the two runner paths (Fly and SSH)
- readme, license, security policy, schemas, lockfile
- interface contracts and JSON schemas
- research, plan, and data model
- project constitution and product spec

### CI and tooling
- use package.json as the version baseline before the first tag
- versioned releases, automatic bumps, stamped app version
- valid YAML for the deploy workflow's issue-report steps
- release-gated Fly deploys, site-only Vercel builds
- continuous deployment to Fly.io on merge to main
- triage failed workflow runs and comment on the PR or commit
- add PNG logo exports + square app icon
- ignore .vercel
- static docs deploy config (clean URLs, esbuild build gate)
- pre-launch checklist and Vercel docs config
- scaffold TypeScript project and tooling

### Other changes
- generalize remote-branch marker and harden entrypoint
- webhook routing and end-to-end pipeline
- trigger evaluation, gateway metering, rendering
- crypto, redaction, and cost
- state machine, slug, glob, budget, policy

