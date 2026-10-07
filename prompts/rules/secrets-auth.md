---
name: secrets-auth
purpose: Secrets, insecure defaults and missing authorization checks in config and auth code.
paths: **/.env, **/.env.*, **/*.env, **/*.yml, **/*.yaml, **/*.toml, **/*.ini, **/*.properties, **/config/**, **/*config*, **/*settings*, **/auth/**, **/*auth*, **/*session*, **/*token*, **/*secret*, **/*credential*, **/*password*, **/*permission*, **/*login*, **/middleware/**
---
Secrets and authorization (config and auth code):
- Secrets: a real-looking key, token, password or private key added to the repository, an example file or a test fixture; a secret written to a log, an error message or a response; a default value that works as a credential when the setting is missing. A missing secret should stop the program, not fall back to a constant.
- Insecure defaults: debug mode, TLS verification off, a wildcard CORS origin with credentials, or an open bind address turned on for everyone rather than only for development.
- Authorization: a route, handler or action that changes data without checking that the caller may do it, or that checks who the caller is but not whether they own the resource (another user's id in the request). A check that fails open on an error or a missing value.
- Tokens and sessions: a secret compared with == instead of a constant-time comparison; a JWT or signature accepted without checking the algorithm, the expiry or the audience; a session not renewed after login or not ended on logout.
