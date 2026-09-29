# Deploy on Fly.io

Fly.io is the recommended way to run quellbot for a team. The server runs as one small always-on machine, and every run gets its own short-lived runner machine that is destroyed when the run ends, so you pay for compute only while quellbot is working.

This guide covers creating the Fly app, attaching a Postgres database, setting the secrets, deploying, and pointing your GitHub App at the new URL, step by step with the exact commands.
