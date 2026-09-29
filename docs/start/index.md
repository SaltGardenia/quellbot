# What is quellbot?

quellbot is an AI teammate that lives in your GitHub repositories as a GitHub App. Put a `quell:` slug on a new issue and it posts a plan, then opens a pull request that you review and merge. It also reviews pull requests, explains failing CI, answers when you mention it, and drafts release notes.

You run it yourself. A small server receives GitHub's webhooks and keeps state in Postgres; the model work happens in a throwaway runner machine on Fly.io or Docker, using your own Claude or OpenAI credential. quellbot never merges, never pushes to your default branch, and never edits your CI workflows.

This page explains the moving parts and the words the rest of the docs use, so the [quickstart](/start/quickstart) and the [deploy guides](/deploy/fly) read easily.
