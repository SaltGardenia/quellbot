# Domains and HTTPS

quellbot needs one stable `https` address. GitHub delivers webhooks to it, the console sign-in returns to it, Fly run machines call back to it, and the console only marks its cookies `Secure` (and sends HSTS) when it is `https`. That address is `PUBLIC_URL`.

This page covers putting quellbot on your own domain on Fly.io and with Docker, what the server does with `PUBLIC_URL`, and how to move to a new address without breaking the GitHub App.

## What depends on PUBLIC_URL

```mermaid
flowchart TB
  P[PUBLIC_URL] --> W["/webhooks/github<br/>(the App's webhook URL)"]
  P --> C["/auth/github/callback<br/>(the App's callback URL)"]
  P --> R["runner callbacks<br/>(Fly; Docker uses RUNNER_CALLBACK_URL)"]
  P --> K["Secure cookies and HSTS<br/>when it is https"]
  P --> H["canonical host:<br/>other hostnames redirect"]
```

- **The GitHub App** stores the webhook and callback URLs built from it. The [setup page](/deploy/github-app) fills them in; change them on GitHub if the address changes.
- **Fly run machines** call back over the internet, so they need `https`. Docker runner containers call back on the same host through `RUNNER_CALLBACK_URL` (`http://quellbot:8080` in Compose) and do not depend on the domain.
- **The canonical host.** When `PUBLIC_URL` is `https`, a browser that reaches the console under any other hostname (the raw `fly.dev` one, an old domain) is redirected to `PUBLIC_URL`. Webhooks, runner callbacks and `/healthz` are never redirected, so nothing configured against an older hostname breaks.

Use the bare origin, with no path and no trailing slash: `https://quellbot.example.com`.

## On Fly.io

Fly terminates TLS for you and issues the certificate.

```sh
fly certs add quellbot.example.com -a <your-app>
fly certs show quellbot.example.com -a <your-app>   # the DNS records to create, and the status
```

Create the records it lists at your DNS provider:

| Domain | Record |
| --- | --- |
| A subdomain, `quellbot.example.com` | `CNAME` to `<your-app>.fly.dev` |
| An apex domain, `example.com` | `A` and `AAAA` to the addresses `fly ips list -a <your-app>` shows |

When `fly certs show` reports the certificate as issued, follow [Moving to a new address](#moving-to-a-new-address). The repository's `fly.toml` already sets `force_https = true` and `TRUST_PROXY = "true"` (only Fly's proxy reaches the app, so the rate limiter may trust its `Fly-Client-IP` header).

## With Docker Compose and Caddy

The compose file has an optional Caddy service that gets and renews a Let's Encrypt certificate:

1. Point `quellbot.example.com` at the machine with an `A` (and, for IPv6, `AAAA`) record.
2. Open ports 80 and 443 to the internet. Port 80 is needed for the certificate challenge and redirects to `https`.
3. In `.env`:

   ```ini [.env]
   DOMAIN=quellbot.example.com
   PUBLIC_URL=https://quellbot.example.com
   ```

4. Start with the profile:

   ```sh
   docker compose --profile https up -d
   docker compose logs -f caddy      # watch it obtain the certificate
   ```

Certificates are kept in the `caddy_data` volume, so a restart does not ask Let's Encrypt again.

## Behind your own reverse proxy

Any proxy that terminates TLS and forwards to the server works. Keep the server's port on `127.0.0.1` (the Compose default) when the proxy runs on the same machine.

::: code-group

```nginx [nginx]
server {
  listen 443 ssl http2;
  server_name quellbot.example.com;
  ssl_certificate     /etc/letsencrypt/live/quellbot.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/quellbot.example.com/privkey.pem;

  # Webhook bodies and pasted credentials are small; 2 MB is plenty.
  client_max_body_size 2m;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
  }
}
```

```text [Caddyfile]
quellbot.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

:::

Two things to get right:

- **Pass the original `Host`.** The server redirects browsers whose host differs from `PUBLIC_URL`'s, so a proxy that rewrites `Host` to `127.0.0.1:8080` sends every console visit into a redirect.
- **Do not set `TRUST_PROXY`.** It tells the server to trust Fly's `Fly-Client-IP` header and is only safe on Fly. Behind your own proxy, rate limits key on the proxy's address, which for a single team is fine.

## Moving to a new address

The App on GitHub holds three URLs built from `PUBLIC_URL`. Change all four things together:

1. On GitHub, open the App's settings (**Settings, Developer settings, GitHub Apps, your App**) and set:
   - **Homepage URL**: `https://<new-host>`
   - **Callback URL**: `https://<new-host>/auth/github/callback`
   - **Webhook URL**: `https://<new-host>/webhooks/github`
2. Set `PUBLIC_URL=https://<new-host>` and restart (`fly secrets set ...` on Fly, edit `.env` and `docker compose up -d` with Compose).
3. Re-run the connect commands if anyone has one open: they carry the host in `--host`.
4. Run the doctor. **Webhook URL** must pass.

Sessions are tied to the host, so everyone signs in once more.

::: check
1. `curl -sI https://<your-host>/healthz` returns `200` with a `strict-transport-security` header.
2. Opening the old hostname in a browser redirects to the new one.
3. `quellbot doctor` passes **PUBLIC_URL**, **Webhook URL** and **Recent deliveries**.
:::

::: trouble
**The browser shows a certificate error.** The certificate is not issued yet. On Fly, `fly certs show` says what it is waiting for (usually DNS). With Caddy, `docker compose logs caddy` shows the Let's Encrypt error; ports 80 and 443 must be reachable from the internet.

**Every console page redirects in a loop, or to the wrong host.** The proxy does not pass the original `Host` header, or `PUBLIC_URL` names a different host than the one you browse to.

**Webhooks fail after the move (doctor: Webhook URL).** The App's webhook URL on GitHub still points at the old host. Update it, then redeliver failed deliveries from the App's **Advanced** tab.

**Sign-in fails with "redirect_uri is not associated with this application".** The App's callback URL does not match `PUBLIC_URL/auth/github/callback` exactly.

**Fly run machines never report back.** `PUBLIC_URL` (or `RUNNER_CALLBACK_URL`) is not `https`, or its certificate is not valid yet.
:::
