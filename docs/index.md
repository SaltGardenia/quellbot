---
layout: home
title: quellbot docs

hero:
  name: quellbot documentation
  text: An AI teammate for your GitHub repos, on your own servers.
  tagline: quellbot turns issues into pull requests, reviews every PR, and explains red CI. It runs on infrastructure you control, with your own model credential, and it never merges for you.
  actions:
    - theme: brand
      text: Try it in 15 minutes
      link: /start/quickstart
    - theme: alt
      text: Deploy on Fly.io
      link: /deploy/fly
    - theme: alt
      text: How a run works
      link: /understand/how-a-run-works

features:
  - icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
    title: Every pull request reviewed
    details: 'A reviewer that reads the change in the context of the repository and leaves its findings on the diff. Tune its tone and scope per repository.'
  - icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>'
    title: Failed CI explained
    details: 'When a check fails, quellbot reads the failing log and posts the likely cause and what to change, so nobody has to dig through it first.'
  - icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><path d="M6 9v12"/></svg>'
    title: Issues become pull requests
    details: 'Open an issue that starts with a <code>quell:</code> slug, or reply <code>/build</code>. quellbot posts a plan, then opens a pull request you can review.'
  - icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>'
    title: A policy gate before every push
    details: 'Fixed rules check every change first. They refuse workflow edits, secrets and oversized diffs. quellbot never pushes to the default branch and never merges.'
  - icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 17 6-6-6-6"/><path d="M12 19h8"/></svg>'
    title: The agents you know
    details: 'It runs the Claude Code and Codex command-line tools themselves, with your own subscription or API key.'
  - icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/></svg>'
    title: Your servers, your keys
    details: 'Deploy on Fly.io or with Docker. Each run gets a throwaway machine that is destroyed when the run ends.'
---

## In one minute

1. Run your own quellbot server with a Postgres database, on Fly.io or with
   Docker, and create a GitHub App for it.
2. Sign in to your instance's console with GitHub. **Get started** walks you
   through connecting a model credential and a runner.
3. Open an issue whose title starts with `quell:`, or comment `/build` on any
   issue. quellbot posts a plan, then a pull request.

<DocClip name="plan-and-build" caption="One issue, start to finish: quellbot posts a plan, a maintainer replies /build, and the pull request appears on the issue." />

::: tip Your servers, your keys
Every model run happens in a throwaway sandbox on your own runner (a Fly.io
machine or a Docker container), with your own model credential, and is removed
when the run ends. The quellbot server itself never runs an agent.
:::
