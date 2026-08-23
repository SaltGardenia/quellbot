#!/usr/bin/env node
/**
 * quellbot connect: attach a model or runner credential to your quellbot
 * account from the terminal.
 *
 *   npx quellbot-connect codex        # ChatGPT/Codex, via a browser approval
 *   npx quellbot-connect claude       # Claude subscription token
 *   npx quellbot-connect fly          # Fly.io runner token
 *
 * Identity: your existing GitHub CLI session (`gh auth token`). You are already
 * authenticated to GitHub, so there is no pairing code, no callback server, and
 * no second login. The token is sent once, used to identify you, never stored.
 *
 * Codex specifically mints a NEW credential through the device-code flow into a
 * throwaway CODEX_HOME. It deliberately does not read ~/.codex/auth.json: that
 * chain rotates on every use, so copying it would make this machine and the
 * server fight over the same refresh token and invalidate one of them.
 *
 * Zero dependencies. Nothing is written outside a temp dir that is removed.
 */
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

const DEFAULT_HOST = 'https://console.quellbot.dev';

const C = process.stdout.isTTY
  ? { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', r: '\x1b[31m', x: '\x1b[0m' }
  : { dim: '', b: '', g: '', r: '', x: '' };

const say = (m = '') => console.log(m);
const ok = (m) => say(`${C.g}✓${C.x} ${m}`);
const bad = (m) => say(`${C.r}✗${C.x} ${m}`);
const note = (m) => say(`${C.dim}${m}${C.x}`);

function usage(code = 0) {
  say(`${C.b}quellbot connect${C.x} - attach a credential to your quellbot account

  ${C.b}npx quellbot-connect codex${C.x}    ChatGPT / Codex  (one browser approval)
  ${C.b}npx quellbot-connect claude${C.x}   Claude subscription token
  ${C.b}npx quellbot-connect fly${C.x}      Fly.io runner token

Identity comes from your GitHub CLI session, so run ${C.b}gh auth login${C.x} first.
Self-hosted? ${C.b}--host https://your-instance${C.x} or QUELLBOT_HOST.`);
  process.exit(code);
}

/** Your GitHub CLI token, used once to identify you. Never stored by us. */
function githubToken() {
  try {
    const t = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (t) return t;
  } catch { /* not installed, or not logged in */ }
  return null;
}

async function post(host, ghToken, payload) {
  const res = await fetch(`${host.replace(/\/+$/, '')}/api/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ghToken}` },
    body: JSON.stringify(payload),
  });
  let body = {};
  try { body = await res.json(); } catch { /* non-JSON error page */ }
  return { status: res.status, body };
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try { execFileSync(cmd, [url], { stdio: 'ignore' }); } catch { /* the URL is printed anyway */ }
}

/**
 * Mint a fresh Codex credential without touching the user's own.
 *
 * Two details make this work: a throwaway CODEX_HOME so their real credentials
 * are untouched, and `cli_auth_credentials_store = "file"` so the CLI writes the
 * chain to disk instead of the OS keyring where we could not read it.
 */
async function mintCodex() {
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-codex-'));
  try {
    writeFileSync(join(dir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    say('Starting a browser approval for ChatGPT...');
    note('(this authorizes quellbot separately; your own `codex` login is untouched)');
    const code = await new Promise((resolve) => {
      let child;
      try {
        child = spawn('codex', ['login', '--device-auth'], {
          env: { ...process.env, CODEX_HOME: dir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch { resolve(127); return; }
      let opened = false;
      const scan = (chunk) => {
        const s = String(chunk);
        process.stdout.write(s);
        const m = /https:\/\/\S*(?:device|activate)\S*/i.exec(s);
        if (m && !opened) { opened = true; openBrowser(m[0]); }
      };
      child.stdout.on('data', scan);
      child.stderr.on('data', scan);
      child.on('error', () => resolve(127));
      child.on('close', (c) => resolve(c ?? 1));
    });
    if (code === 127) return { error: 'The `codex` CLI is not installed. Install it, or connect an OpenAI API key instead.' };
    if (code !== 0) return { error: 'The codex login did not complete.' };
    const authPath = join(dir, 'auth.json');
    if (!existsSync(authPath)) return { error: 'codex did not write an auth.json (is the CLI up to date?).' };
    const raw = readFileSync(authPath, 'utf8');
    const t = JSON.parse(raw).tokens ?? {};
    if (!['id_token', 'access_token', 'refresh_token'].every((f) => typeof t[f] === 'string')) {
      return { error: 'The credential codex produced is missing required tokens.' };
    }
    return { kind: 'codex_chatgpt', secret: raw };
  } catch (e) {
    return { error: e.message };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // the temp chain never lingers
  }
}

async function promptSecret(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function gather(what) {
  if (what === 'codex') {
    if (process.env.OPENAI_API_KEY) {
      return { kind: 'codex_api_key', secret: process.env.OPENAI_API_KEY, label: 'OpenAI API key ($OPENAI_API_KEY)' };
    }
    const r = await mintCodex();
    return r.error ? r : { ...r, label: 'ChatGPT subscription (newly authorized)' };
  }
  if (what === 'claude') {
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      return { kind: 'claude_oauth', secret: process.env.CLAUDE_CODE_OAUTH_TOKEN, label: 'Claude subscription ($CLAUDE_CODE_OAUTH_TOKEN)' };
    }
    note('Run `claude setup-token` in another terminal, then paste the sk-ant-oat01-… value.');
    const secret = await promptSecret('Claude token: ');
    if (!secret) return { error: 'No token entered.' };
    // A static ~1-year token: shape-check leniently, let the server decide.
    return { kind: secret.startsWith('sk-ant-oat') ? 'claude_oauth' : 'claude_api_key', secret, label: 'Claude token' };
  }
  if (what === 'fly') {
    if (process.env.FLY_API_TOKEN) return { kind: 'fly', secret: process.env.FLY_API_TOKEN, label: 'Fly token ($FLY_API_TOKEN)' };
    for (const bin of ['flyctl', 'fly']) {
      try {
        const t = execFileSync(bin, ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (t) return { kind: 'fly', secret: t, label: `Fly token (\`${bin} auth token\`)` };
      } catch { /* not installed / not logged in */ }
    }
    return { error: 'No Fly token found. Run `fly auth login` first.' };
  }
  return { error: `Unknown target "${what}". Try codex, claude, or fly.` };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) usage(0);
  const valueOf = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const host = valueOf('host') || process.env.QUELLBOT_HOST || DEFAULT_HOST;
  const what = argv.find((a) => !a.startsWith('--') && a !== valueOf('host'));

  say(`${C.b}quellbot connect${C.x} ${C.dim}-> ${host}${C.x}\n`);
  if (!what) usage(1);

  const ghToken = githubToken();
  if (!ghToken) {
    bad('No GitHub CLI session found.');
    note('quellbot identifies you by your GitHub login. Run `gh auth login`, then re-run this.');
    process.exit(1);
  }

  const cred = await gather(what);
  if (cred.error) { bad(cred.error); process.exit(1); }

  process.stdout.write(`\nConnecting ${cred.label}... `);
  try {
    const { status, body } = await post(host, ghToken, { kind: cred.kind, secret: cred.secret });
    if (status === 200) {
      say(`${C.g}done${C.x}${body.account ? ` ${C.dim}(@${body.account})${C.x}` : ''}`);
      say('');
      ok('Connected. Check Connections in the console to confirm.');
      return;
    }
    say(`${C.r}failed${C.x}`);
    say('');
    bad(body.detail || body.error || `Server returned ${status}.`);
    process.exit(1);
  } catch (e) {
    say(`${C.r}failed${C.x}`);
    bad(`Could not reach ${host}: ${e.message}`);
    process.exit(1);
  }
}

main().catch((e) => { bad(e.message); process.exit(1); });
