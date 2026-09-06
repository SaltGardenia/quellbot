# Changelog

## v0.9.0 (2026-09-06)

### Features
- search presence, a blog, and IndexNow ([#99](https://github.com/abdulmunimjemal/quellbot/pull/99))

### Fixes
- quiet the connect CLI, make ctrl+c work, unbreak two dead links ([#103](https://github.com/abdulmunimjemal/quellbot/pull/103))
- generate the console screenshots, and drop the personal byline ([#102](https://github.com/abdulmunimjemal/quellbot/pull/102))
- give every page its own social card, and unbreak the post CTA ([#100](https://github.com/abdulmunimjemal/quellbot/pull/100))

### Site and docs
- generate the console screenshots, and drop the personal byline ([#102](https://github.com/abdulmunimjemal/quellbot/pull/102))
- give every page its own social card, and unbreak the post CTA ([#100](https://github.com/abdulmunimjemal/quellbot/pull/100))
- search presence, a blog, and IndexNow ([#99](https://github.com/abdulmunimjemal/quellbot/pull/99))

### CI and tooling
- correct the npm page metadata ([#101](https://github.com/abdulmunimjemal/quellbot/pull/101))

## v0.8.1 (2026-09-01)

### Fixes
- a purged account cannot use the session that outlived it ([#95](https://github.com/abdulmunimjemal/quellbot/pull/95))

## v0.8.0 (2026-09-01)

### Features
- the accounts list becomes a table, and the Pulse columns stop wasting space ([#92](https://github.com/abdulmunimjemal/quellbot/pull/92))

## v0.7.0 (2026-09-01)

### Features
- the accounts list and the per-account support view ([#89](https://github.com/abdulmunimjemal/quellbot/pull/89))
- an operator console at /app/admin ([#88](https://github.com/abdulmunimjemal/quellbot/pull/88))

## v0.6.0 (2026-08-31)

### Features
- feedback widget on every page, and the per-run cap stops being a setting ([#84](https://github.com/abdulmunimjemal/quellbot/pull/84))

### Fixes
- untrack the node_modules symlink that broke CI ([#85](https://github.com/abdulmunimjemal/quellbot/pull/85))
- live PR state, lane-aware defaults, bounded cards, and deletion that cancels billing ([#83](https://github.com/abdulmunimjemal/quellbot/pull/83))
- restore-verify rebuilds the schema the dump carries ([#82](https://github.com/abdulmunimjemal/quellbot/pull/82))
- pin the Postgres 17 client and retry a cold pooler connection ([#81](https://github.com/abdulmunimjemal/quellbot/pull/81))

## v0.5.1 (2026-08-31)

### Fixes
- no dead space on Connections, one styled dropdown everywhere, nav badge hugs its count ([#78](https://github.com/abdulmunimjemal/quellbot/pull/78))

## v0.5.0 (2026-08-30)

### Features
- paginated, searchable runs feed backed by account-scoped queries ([#73](https://github.com/abdulmunimjemal/quellbot/pull/73))

## v0.4.1 (2026-08-29)

### CI and tooling
- remove invitations ([#70](https://github.com/abdulmunimjemal/quellbot/pull/70))

## v0.4.0 (2026-08-29)

### Features
- screens from the Claude Design console (overview, run detail, repositories, connections, triggers, usage, billing, setup) ([#65](https://github.com/abdulmunimjemal/quellbot/pull/65))

## v0.3.0 (2026-08-29)

### Features
- design-system primitives, shell, and icons from the Claude Design console ([#63](https://github.com/abdulmunimjemal/quellbot/pull/63))

### CI and tooling
- grant actions:write so the release job can dispatch CI ([#62](https://github.com/abdulmunimjemal/quellbot/pull/62))

## v0.2.0 (2026-08-29)

### Features
- Cloudflare-aware client IP and optional origin enforcement ([#58](https://github.com/abdulmunimjemal/quellbot/pull/58))
- account soft delete, session expiry, runner-default reviews, legal entity, analytics ([#53](https://github.com/abdulmunimjemal/quellbot/pull/53))
- run stream home and run-first detail page ([#50](https://github.com/abdulmunimjemal/quellbot/pull/50))
- centre the site on a 1320px measure with real gutters, and make the phone layout first-class ([#49](https://github.com/abdulmunimjemal/quellbot/pull/49))
- transactional emails from the Quellbot Emails design, a Pro receipt, and a canonical host ([#48](https://github.com/abdulmunimjemal/quellbot/pull/48))
- cut the landing copy to landing-page length, drop the receipts band ([#47](https://github.com/abdulmunimjemal/quellbot/pull/47))
- landing page from the Quellbot Website canvas, brand everywhere ([#46](https://github.com/abdulmunimjemal/quellbot/pull/46))
- flat hero, waves removed ([#45](https://github.com/abdulmunimjemal/quellbot/pull/45))
- scroll reveals, hover micro-interactions, and a WebGL phosphor field in the hero ([#42](https://github.com/abdulmunimjemal/quellbot/pull/42))
- v2 brand across the site and sign-in, with a one-variable accent ([#41](https://github.com/abdulmunimjemal/quellbot/pull/41))
- guided Get started onboarding, from signup or payment to first run ([#39](https://github.com/abdulmunimjemal/quellbot/pull/39))
- pricing as its own page, with the site header and a Pricing tab ([#35](https://github.com/abdulmunimjemal/quellbot/pull/35))
- time budget follows the chosen effort
- one command per lane, designed for every case
- one-command connect, lane-correct models, DRY cleanup
- durable Codex auth (token rotation) + connect CLI
- review/CI/reply compute on the user's Fly runner (flag-gated)
- budget accounting soft cap + constitution v1.2.0 and 008 plan
- review verdicts, delta re-reviews, committable suggestions, Codex parity
- whole-dev-loop teammate (review, CI triage, replies) + Claude/Codex lanes
- account budget caps, health alerts + email ([#5](https://github.com/abdulmunimjemal/quellbot/pull/5))
- auto-create sandbox app in the user's Fly + public image workflow
- token-only Fly onboarding + admin-only default runner
- require each account to bring its own Fly runner
- client-side theme toggle (no reload)
- redesigned docs site (landing + guide) on the Claude Design system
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
- close slow clients ([#57](https://github.com/abdulmunimjemal/quellbot/pull/57))
- serve the root directory itself as the Vercel output ([#55](https://github.com/abdulmunimjemal/quellbot/pull/55))
- address review comments on #50 and #51 ([#52](https://github.com/abdulmunimjemal/quellbot/pull/52))
- launch audit (site, billing copy, console, control plane) ([#51](https://github.com/abdulmunimjemal/quellbot/pull/51))
- size the pricing period indicator to the active button, not half the control ([#44](https://github.com/abdulmunimjemal/quellbot/pull/44))
- clamp the hero counter easing so it never shows a negative frame ([#43](https://github.com/abdulmunimjemal/quellbot/pull/43))
- unbreak the Upgrade button and deep-link the whole buy flow ([#38](https://github.com/abdulmunimjemal/quellbot/pull/38))
- review follow-ups, and drop the pricing explainer cards ([#37](https://github.com/abdulmunimjemal/quellbot/pull/37))
- mint a durable Fly token, not the CLI session token
- create the sandbox app from the review path too
- install CA certificates - why Codex reviews never returned
- run reviews in an empty directory, not the app tree
- stop putting CODEX_HOME in the system temp dir
- give the codex lane a real time budget (10 min)
- dynamic model lists + working Codex ChatGPT auth
- Repository scrollable view (#10) ([#11](https://github.com/abdulmunimjemal/quellbot/pull/11))
- repo-page spacing + motion polish
- run-detail verdict + timeline, durable PR links, card wrapping
- strict per-tenant isolation for runs, spend, and budgets
- symmetric run-detail columns, full-width layout, richer stats
- constrain button SVG icons so they don't fill the button
- pin real base SHA so the remote compare/diff works

### Site and docs
- serve the root directory itself as the Vercel output ([#55](https://github.com/abdulmunimjemal/quellbot/pull/55))
- centre the site on a 1320px measure with real gutters, and make the phone layout first-class ([#49](https://github.com/abdulmunimjemal/quellbot/pull/49))
- cut the landing copy to landing-page length, drop the receipts band ([#47](https://github.com/abdulmunimjemal/quellbot/pull/47))
- landing page from the Quellbot Website canvas, brand everywhere ([#46](https://github.com/abdulmunimjemal/quellbot/pull/46))
- flat hero, waves removed ([#45](https://github.com/abdulmunimjemal/quellbot/pull/45))
- size the pricing period indicator to the active button, not half the control ([#44](https://github.com/abdulmunimjemal/quellbot/pull/44))
- clamp the hero counter easing so it never shows a negative frame ([#43](https://github.com/abdulmunimjemal/quellbot/pull/43))
- scroll reveals, hover micro-interactions, and a WebGL phosphor field in the hero ([#42](https://github.com/abdulmunimjemal/quellbot/pull/42))
- v2 brand across the site and sign-in, with a one-variable accent ([#41](https://github.com/abdulmunimjemal/quellbot/pull/41))
- hosted-only framing everywhere; drop MIT and self-host claims ([#40](https://github.com/abdulmunimjemal/quellbot/pull/40))
- pricing as its own page, with the site header and a Pricing tab ([#35](https://github.com/abdulmunimjemal/quellbot/pull/35))
- Terms & Privacy consent gate (spec-driven design) ([#18](https://github.com/abdulmunimjemal/quellbot/pull/18))
- centralized single-owner management (spec-driven design) ([#17](https://github.com/abdulmunimjemal/quellbot/pull/17))
- /plan + /build issue commands (spec-driven design) ([#16](https://github.com/abdulmunimjemal/quellbot/pull/16))
- match README and config schema to the current product ([#9](https://github.com/abdulmunimjemal/quellbot/pull/9))
- vary the Run a fix example so it differs from the hero pillar ([#3](https://github.com/abdulmunimjemal/quellbot/pull/3))
- align pillars stacking breakpoint with the hero (820 to 900)
- full-width landing, position as bug fixes & code reviews, richer how-to
- animate the security section and make the runner picker interactive
- standard docs layout for the how-to guide
- token-only Fly setup (org token via dashboard or CLI); refreshed screenshot
- Fly setup how-to + SaaS positioning
- proper landing + how-to guide with product screenshots
- redesigned docs site (landing + guide) on the Claude Design system
- clarify deployment env lives on the control-plane host, not in a repo
- VitePress documentation site
- real-user setup flow for the two runner paths (Fly and SSH)
- readme, license, security policy, schemas, lockfile
- interface contracts and JSON schemas
- research, plan, and data model
- project constitution and product spec

### CI and tooling
- use package.json as the version baseline before the first tag ([#60](https://github.com/abdulmunimjemal/quellbot/pull/60))
- versioned releases, automatic bumps, stamped app version ([#59](https://github.com/abdulmunimjemal/quellbot/pull/59))
- valid YAML for the deploy workflow's issue-report steps ([#56](https://github.com/abdulmunimjemal/quellbot/pull/56))
- release-gated Fly deploys, site-only Vercel builds ([#54](https://github.com/abdulmunimjemal/quellbot/pull/54))
- continuous deployment to Fly.io on merge to main ([#4](https://github.com/abdulmunimjemal/quellbot/pull/4))
- triage failed workflow runs and comment on the PR or commit
- add PNG logo exports + square app icon
- ignore .vercel
- static docs deploy config (clean URLs, esbuild build gate)
- pre-launch checklist and Vercel docs config
- scaffold TypeScript project and tooling

### Other changes
- Billing: Free / Pro $29 / Pro Yearly $290, one plan, consent redesign ([#36](https://github.com/abdulmunimjemal/quellbot/pull/36))
- Launch readiness: compute locality, payments, consent, abuse limits, plan/build ([#34](https://github.com/abdulmunimjemal/quellbot/pull/34))
- generalize remote-branch marker and harden entrypoint
- webhook routing and end-to-end pipeline
- trigger evaluation, gateway metering, rendering
- crypto, redaction, and cost
- state machine, slug, glob, budget, policy

