# Architecture

quellbot has three parts. A control plane receives GitHub's webhooks, keeps state in Postgres and serves the console. Runner machines, started on Fly.io or Docker for one run each, do the model work with your credential. GitHub is where everything shows up: plans, pull requests, reviews and comments.

```mermaid
flowchart TB
  gh["<b>GitHub</b><br/>issues, pull requests, checks"]
  cp["<b>Control plane</b><br/>webhooks, console, policy gate"]
  db[("<b>Postgres</b>")]
  rn["<b>Runner machine</b><br/>one per run, then destroyed"]
  ai["<b>Model provider</b><br/>Anthropic or OpenAI"]

  gh -- webhooks --> cp
  cp -- state --> db
  cp -- starts a run --> rn
  rn -- your credential --> ai
  cp -- plans, reviews, pull requests --> gh

  class cp accent
```

This page explains each part, why the control plane never runs model work itself, and how the pieces talk to each other.
