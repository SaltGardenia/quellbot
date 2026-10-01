#!/usr/bin/env node
/**
 * quellbot connect: attach a model or runner credential to your quellbot
 * account from the terminal.
 *
 *   npx quellbot-connect codex  <CODE> --host <URL>   # ChatGPT/Codex, via a browser approval
 *   npx quellbot-connect claude <CODE> --host <URL>   # Claude subscription token
 *   npx quellbot-connect fly    <CODE> --host <URL>   # Fly.io runner token
 *
 * <CODE> and <URL> come from your quellbot instance's console (Connections),
 * which shows the whole line ready to paste. The code is the identity: it was
 * minted for one signed-in account and expires in minutes, so there is nothing
 * to install, no separate login, and no redirect.
 *
 * There is deliberately no default host. A credential is only ever sent to the
 * instance named on the command line (or in QUELLBOT_HOST), over https unless
 * that instance is on this machine, and the host is printed before it is sent.
 *
 * Codex specifically mints a NEW credential through the device-code flow into a
 * throwaway CODEX_HOME. It deliberately does not read ~/.codex/auth.json: that
 * chain rotates on every use, so copying it would make this machine and the
 * server fight over the same refresh token and invalidate one of them.
 *
 * Zero dependencies. Nothing is written outside a temp dir that is removed.
 */
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

/** What each target is called in the log. */
const LANES = { codex: 'Codex (OpenAI)', claude: 'Claude (Anthropic)', fly: 'Fly.io runner' };

const C = process.stdout.isTTY
  ? { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', x: '\x1b[0m' }
  : { dim: '', b: '', g: '', r: '', y: '', x: '' };

const say = (m = '') => console.log(m);

/**
 * A framed step log, so a run reads as a sequence of things that happened
 * rather than loose lines interleaved with vendor output.
 *   head -> step/active/cont -> foot
 */
const bar = () => say(`${C.dim}│${C.x}`);
const head = (m) => {
  say(`${C.dim}┌${C.x}  ${C.b}${m}${C.x}`);
  bar();
};
const step = (m) => {
  say(`${C.g}◇${C.x}  ${m}`);
  bar();
};
const active = (m) => say(`${C.b}●${C.x}  ${m}`);
/** A continuation line inside the frame (vendor output, notes, echoed commands). */
const cont = (m = '') => say(m === '' ? `${C.dim}│${C.x}` : `${C.dim}│${C.x}  ${m}`);
const foot = (m) => say(`${C.dim}└${C.x}  ${m}`);
const bad = (m) => {
  say(`${C.r}▲${C.x}  ${m}`);
};

function usage(code = 0) {
  say(`${C.b}quellbot connect${C.x} - attach a credential to your quellbot account

  ${C.b}npx quellbot-connect codex  <CODE> --host <URL>${C.x}   ChatGPT / Codex  (one browser approval)
  ${C.b}npx quellbot-connect claude <CODE> --host <URL>${C.x}   Claude subscription  (one browser approval)
  ${C.b}npx quellbot-connect fly    <CODE> --host <URL>${C.x}   Fly.io runner token

Copy the whole command, ready to paste, from your quellbot instance's console
under ${C.b}Connections${C.x}. The code expires in 10 minutes.
${C.b}--host${C.x} (or QUELLBOT_HOST) is required: it is your instance's address, and
the only place your credential is sent. It must be https unless it is localhost.`);
  process.exit(code);
}

/** Whether a command exists on PATH and runs, so we can bail before narrating. */
function hasTool(bin) {
  try {
    execFileSync(bin, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function post(host, connectCode, payload) {
  const res = await fetch(`${host.replace(/\/+$/, '')}/api/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connectCode}` },
    body: JSON.stringify(payload),
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    /* non-JSON error page */
  }
  return { status: res.status, body };
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try {
    execFileSync(cmd, [url], { stdio: 'ignore' });
  } catch {
    /* the URL is printed anyway */
  }
}

/**
 * Mint a fresh Codex credential without touching the user's own.
 *
 * Two details make this work: a throwaway CODEX_HOME so their real credentials
 * are untouched, and `cli_auth_credentials_store = "file"` so the CLI writes the
 * chain to disk instead of the OS keyring where we could not read it.
 */
/** Vendor CLIs colourise and redraw; match and print on the plain text. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences start with the ESC control character.
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\u001b[()][AB012]/g, '');

/**
 * An echo for a child CLI's output that prints each distinct line once.
 *
 * These tools redraw their whole screen on a timer, so echoing every chunk
 * repeated the same banner and URL once per frame (dozens of times in a short
 * run, far more in a real one) and leaked raw escape sequences into the frame.
 * From the outside that reads as the command launching over and over.
 */
function vendorEcho(onLine) {
  const seen = new Set();
  const emit = (record) => {
    // Strip ANSI only once a whole record is in hand: an escape sequence split
    // across two chunks would otherwise leak its tail bytes into the frame.
    const l = stripAnsi(record).trimEnd();
    if (!l) return;
    // Matching happens on the whole line for the same reason. Against raw
    // chunks a URL cut in half matched its own prefix, so we opened a truncated
    // link and then never opened the real one, and a token split the same way
    // was missed entirely.
    if (onLine) onLine(l);
    // Progress lines animate by trailing dots or a spinner glyph, so key on
    // the line without them: "Waiting..." is the same line as "Waiting.".
    const key = l.replace(/[.\u2026\s|/\\-]+$/, '');
    if (seen.has(key)) return;
    seen.add(key);
    cont(l);
  };
  /**
   * One assembler per stream. stdout and stderr interleave arbitrarily, so a
   * single shared buffer splices a half-written stdout line onto the next
   * stderr write and corrupts the record we match on. Dedupe state is shared,
   * because a redraw is a redraw whichever stream it came from.
   */
  return () => {
    let buf = '';
    const push = (chunk) => {
      buf += String(chunk);
      const parts = buf.split(/\r\n|[\r\n]/);
      buf = parts.pop() ?? '';
      for (const part of parts) emit(part);
    };
    push.flush = () => {
      const rest = buf;
      buf = '';
      if (rest) emit(rest);
    };
    return push;
  };
}

/**
 * Ctrl+C has to take the vendor CLI down with us. Without this the parent
 * exited and left the child holding the terminal, which is worse than not
 * quitting at all: the prompt never comes back and the next Ctrl+C goes to an
 * orphan. Returns a function that removes the handlers again.
 */
function interruptible(child) {
  const stop = (label, code) => () => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      say('');
      bad(label);
      foot('nothing was connected.');
      say('');
      process.exit(code);
    };
    // Exit only once the child is actually gone. Signalling and exiting in the
    // same tick leaves the orphan this exists to prevent whenever the child
    // traps SIGTERM, cleans up slowly, or ignores it outright.
    child.once('close', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
      finish();
    }, 2000);
    if (t.unref) t.unref();
  };
  const onInt = stop('cancelled.', 130);
  const onTerm = stop('terminated.', 143);
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  return () => {
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
  };
}

async function mintCodex() {
  if (!hasTool('codex')) {
    return {
      error: 'the `codex` CLI is not installed, so there is nothing to authorize.',
      hint: ['install it:   npm i -g @openai/codex', 'or skip it:   set OPENAI_API_KEY=sk-... and run the same command again'].join('\n'),
    };
  }
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-codex-'));
  try {
    writeFileSync(join(dir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    active('signing in via Codex device authorization. open the URL Codex prints');
    cont('below, enter the one-time code, and approve in your browser.');
    cont();
    // Say this BEFORE it can bite: Codex exits early with the reason buried in
    // its own output, and the fix is a one-time setting most people don't know.
    cont(`${C.dim}note: if your ChatGPT account doesn't have device-code auth enabled,${C.x}`);
    cont(`${C.dim}Codex will exit early. enable it at https://chatgpt.com/#settings/Security${C.x}`);
    cont(`${C.dim}then re-run this command. quellbot is authorized separately, so your${C.x}`);
    cont(`${C.dim}own \`codex\` login keeps working.${C.x}`);
    cont();
    cont(`${C.dim}$ codex login --device-auth${C.x}`);
    cont();
    // Set while codex runs, read after it exits to explain an early exit.
    let needsSetting = false;
    const code = await new Promise((resolve) => {
      let child;
      try {
        child = spawn('codex', ['login', '--device-auth'], {
          env: { ...process.env, CODEX_HOME: dir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        resolve(127);
        return;
      }
      const release = interruptible(child);
      let opened = false;
      // Indent vendor output into the frame so the run reads as one flow, each
      // distinct line once rather than once per redraw, and match on the whole
      // line the echo assembled.
      const scan = vendorEcho((line) => {
        if (/device code authorization/i.test(line)) needsSetting = true;
        const m = /https:\/\/[^\s'"<>)]+/i.exec(line);
        if (m && !opened && /device|activate/i.test(m[0])) {
          opened = true;
          openBrowser(m[0]);
          cont(`${C.dim}» opened ${m[0]} in browser (paste manually if it didn't open)${C.x}`);
        }
      });
      const out = scan();
      const err = scan();
      child.stdout.on('data', out);
      child.stderr.on('data', err);
      child.on('error', () => {
        release();
        resolve(127);
      });
      child.on('close', (c) => {
        out.flush();
        err.flush();
        release();
        resolve(c ?? 1);
      });
    });
    if (code === 127) {
      return {
        error: 'the `codex` CLI is not installed, so there is nothing to authorize.',
        hint: ['install it:   npm i -g @openai/codex', 'or skip it:   set OPENAI_API_KEY=sk-... and run the same command again'].join('\n'),
      };
    }
    if (code !== 0) {
      if (needsSetting) {
        return {
          error: 'ChatGPT needs device-code authorization enabled before this can work.',
          hint: [
            'Turn it on once at https://chatgpt.com/#settings/Security ("device code authorization"), then re-run this command.',
            'Or skip it with an API key: set OPENAI_API_KEY=sk-... and run the same command again.',
          ].join('\n'),
        };
      }
      return {
        error: 'the Codex login did not finish.',
        hint: 'run the command again when you are ready to approve it in the browser.',
      };
    }
    const authPath = join(dir, 'auth.json');
    if (!existsSync(authPath)) {
      return {
        error: 'Codex signed in but wrote no credential file.',
        hint: 'update the CLI (`npm i -g @openai/codex@latest`) and try again.',
      };
    }
    const raw = readFileSync(authPath, 'utf8');
    const t = JSON.parse(raw).tokens ?? {};
    if (!['id_token', 'access_token', 'refresh_token'].every((f) => typeof t[f] === 'string')) {
      return {
        error: 'the credential Codex produced is incomplete.',
        hint: 'sign out (`codex logout`) and run this again, or use an OpenAI API key.',
      };
    }
    return { kind: 'codex_chatgpt', secret: raw };
  } catch (e) {
    return { error: e.message };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // the temp chain never lingers
  }
}

/**
 * Mint a Claude subscription token with the CLI, so nobody copies a secret by
 * hand. `claude setup-token` does the browser round trip and prints a
 * long-lived sk-ant-oat01 token; we capture it straight from its output.
 *
 * Unlike codex there is no chain to fight over: the token is static for about a
 * year, so this neither disturbs nor depends on the local login.
 */
async function mintClaude() {
  if (!hasTool('claude')) {
    return {
      error: 'the `claude` CLI is not installed, so I cannot mint a token for you.',
      manual: true,
      hint: 'install it with `npm i -g @anthropic-ai/claude-code` to skip the paste next time.',
    };
  }
  active('creating a Claude subscription token. approve in your browser when');
  cont('Claude Code opens it.');
  cont();
  cont(`${C.dim}$ claude setup-token${C.x}`);
  cont();
  let token = '';
  const code = await new Promise((resolve) => {
    let child;
    try {
      child = spawn('claude', ['setup-token'], { stdio: ['inherit', 'pipe', 'pipe'] });
    } catch {
      resolve(127);
      return;
    }
    const release = interruptible(child);
    let opened = false;
    const scan = vendorEcho((line) => {
      const t = /sk-ant-oat[\w-]+/.exec(line);
      if (t) token = t[0];
      const u = /https:\/\/[^\s'"<>)]+/i.exec(line);
      if (u && !opened && /anthropic|claude/i.test(u[0])) {
        opened = true;
        openBrowser(u[0]);
        cont(`${C.dim}» opened ${u[0]} in browser (paste manually if it didn't open)${C.x}`);
      }
    });
    const out = scan();
    const err = scan();
    child.stdout.on('data', out);
    child.stderr.on('data', err);
    child.on('error', () => {
      release();
      resolve(127);
    });
    child.on('close', (c) => {
      out.flush();
      err.flush();
      release();
      resolve(c ?? 1);
    });
  });
  if (code === 127) {
    return {
      error: 'the `claude` CLI is not installed, so I cannot mint a token for you.',
      manual: true,
      hint: 'install it with `npm i -g @anthropic-ai/claude-code` to skip the paste next time.',
    };
  }
  if (!token) {
    return {
      error: '`claude setup-token` did not produce a token.',
      manual: true,
      hint: 'a Claude subscription is required for a setup token; an API key works too.',
    };
  }
  return { kind: 'claude_oauth', secret: token, label: 'authorized' };
}

async function promptSecret(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** The user's Fly org, so the minted token is scoped to the right one. */
function flyOrgSlug(bin) {
  try {
    const out = execFileSync(bin, ['orgs', 'list', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const parsed = JSON.parse(out);
    // `fly orgs list --json` is {slug: "Display Name"}, so the SLUG is the key.
    // Older/array shapes carry it as a field instead.
    const slugs = Array.isArray(parsed) ? parsed.map((o) => o.Slug ?? o.slug).filter(Boolean) : Object.keys(parsed);
    const personal = slugs.find((sName) => sName === 'personal');
    if (personal) return personal;
    if (slugs.length) return String(slugs[0]);
  } catch {
    /* fall back below */
  }
  return 'personal';
}

async function gather(what) {
  if (what === 'codex') {
    if (process.env.OPENAI_API_KEY) {
      return { kind: 'codex_api_key', secret: process.env.OPENAI_API_KEY, label: 'using the OpenAI API key from $OPENAI_API_KEY' };
    }
    const r = await mintCodex();
    return r.error ? r : { ...r, label: 'authorized' };
  }
  if (what === 'claude') {
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      return { kind: 'claude_oauth', secret: process.env.CLAUDE_CODE_OAUTH_TOKEN, label: 'using the token from $CLAUDE_CODE_OAUTH_TOKEN' };
    }
    if (process.env.ANTHROPIC_API_KEY) {
      return { kind: 'claude_api_key', secret: process.env.ANTHROPIC_API_KEY, label: 'using the API key from $ANTHROPIC_API_KEY' };
    }
    const r = await mintClaude();
    if (!r.error) return r;
    // Only fall back to typing it in if the CLI could not do it for us.
    if (!r.manual) return r;
    bad(r.error);
    if (r.hint) cont(`${C.dim}${r.hint}${C.x}`);
    cont();
    active('paste a Claude subscription token instead');
    cont(`${C.dim}run \`claude setup-token\` elsewhere, then paste the sk-ant-oat01-… value.${C.x}`);
    cont();
    const secret = await promptSecret(`${C.dim}│${C.x}  token: `);
    if (!secret) return { error: 'no token entered.' };
    // A static ~1-year token: shape-check leniently, let the server decide.
    return { kind: secret.startsWith('sk-ant-oat') ? 'claude_oauth' : 'claude_api_key', secret, label: 'token accepted' };
  }
  if (what === 'fly') {
    if (process.env.FLY_API_TOKEN) return { kind: 'fly', secret: process.env.FLY_API_TOKEN, label: 'using the token from $FLY_API_TOKEN' };
    const bin = ['flyctl', 'fly'].find((b) => hasTool(b));
    if (!bin) {
      return {
        error: 'flyctl is not installed, so there is no Fly token to read.',
        hint: ['install it:   https://fly.io/docs/flyctl/install', 'then sign in: fly auth login'].join('\n'),
      };
    }
    // Mint a LONG-LIVED org token rather than reading `fly auth token`.
    // That command returns the CLI's own session macaroon, which expires and
    // rotates: it works the day you connect and then quietly starts returning
    // 403 on machine create, which reads as quellbot being broken. An org
    // deploy token is scoped to the org, survives CLI re-logins, and is what
    // creating the sandbox app and launching machines actually needs.
    const org = flyOrgSlug(bin);
    try {
      const out = execFileSync(bin, ['tokens', 'create', 'org', org, '--name', 'quellbot-runner', '--expiry', '8760h'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const tok = (/FlyV1 [A-Za-z0-9_,=/+-]+/.exec(out) ?? [])[0];
      if (tok) return { kind: 'fly', secret: tok.trim(), label: `minted a year-long Fly token for org ${org}` };
    } catch {
      /* fall through to the session token below */
    }
    // Older flyctl without `tokens create org`: use the session token and say
    // plainly that it will need reconnecting, rather than failing later.
    try {
      const t = execFileSync(bin, ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (t) {
        cont(`${C.y}!${C.x} ${C.dim}could not mint an org token, using this CLI session's token instead.${C.x}`);
        cont(`${C.dim}  it expires, so reconnect if Fly starts refusing runs.${C.x}`);
        return { kind: 'fly', secret: t, label: `read the session token from \`${bin} auth token\`` };
      }
    } catch {
      /* nothing usable */
    }
    return {
      error: 'could not get a Fly token from this machine.',
      hint: ['sign in first:  fly auth login', 'or pass one in:  set FLY_API_TOKEN=... and run the same command again'].join('\n'),
    };
  }

  return { error: `Unknown target "${what}". Try codex, claude, or fly.` };
}

/** Hosts that are this machine, where plain http never leaves it. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Check the host a credential is about to be sent to. Returns the base URL to
 * post to, or an error. There is no default: guessing a host is exactly how a
 * self-hosted user's credential would end up on someone else's server.
 */
export function checkHost(raw) {
  if (!raw) {
    return {
      error: 'no quellbot host given, so there is nowhere safe to send the credential.',
      hint: [
        'copy the whole command from your quellbot console, under Connections.',
        'it ends in --host <your instance>, the only server your credential goes to.',
        'or pass it yourself:  --host https://quellbot.example.com  (or set QUELLBOT_HOST)',
      ].join('\n'),
    };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: `"${raw}" is not a URL.`, hint: 'pass your instance address, for example --host https://quellbot.example.com' };
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return {
      error: `refusing to send a credential to ${url.protocol}//${url.host}: it is not https.`,
      hint: "use your instance's https address. plain http is only allowed for localhost.",
    };
  }
  if (url.username || url.password || url.search || url.hash) {
    return {
      error: 'the host must be a plain address, without credentials, a query or a fragment.',
      hint: 'for example --host https://quellbot.example.com',
    };
  }
  return { base: `${url.origin}${url.pathname}`.replace(/\/+$/, '') };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) usage(0);
  const flagValue = (n) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rawHost = flagValue('host') || process.env.QUELLBOT_HOST || '';
  const positional = argv.filter((a) => !a.startsWith('--') && a !== flagValue('host'));
  const what = positional[0];
  const connectCode = positional[1] || flagValue('code') || process.env.QUELLBOT_CODE;

  if (!what || !LANES[what]) {
    if (what) {
      say('');
      bad(`Unknown target "${what}".`);
      say('');
    }
    usage(what ? 1 : 0);
  }

  head(`quellbot connect ${what}`);

  const checked = checkHost(rawHost);
  if (checked.error) {
    bad(checked.error);
    cont();
    for (const l of checked.hint.split('\n')) cont(`${C.dim}${l}${C.x}`);
    foot('nothing was connected.');
    say('');
    process.exit(1);
  }
  const host = checked.base;

  if (!connectCode) {
    bad('missing your connect code.');
    cont();
    cont(`${C.dim}open your quellbot console under Connections, get the connect command,${C.x}`);
    cont(`${C.dim}and paste the whole line it shows. the code is what identifies you.${C.x}`);
    foot('nothing was connected.');
    say('');
    process.exit(1);
  }
  step(`connecting ${LANES[what]} to ${host}`);

  const cred = await gather(what);
  if (cred.error) {
    bad(cred.error);
    if (cred.hint) {
      cont();
      for (const l of String(cred.hint).split('\n')) cont(`${C.dim}${l}${C.x}`);
    }
    foot('nothing was connected.');
    say('');
    process.exit(1);
  }
  step(cred.label);

  // Say where the secret is going immediately before it goes, so a wrong or
  // unexpected host is visible in the log of the very run that used it.
  step(`sending the credential to ${C.b}${host}${C.x}`);
  try {
    const { status, body } = await post(host, connectCode, { kind: cred.kind, secret: cred.secret });
    if (status === 200) {
      step(`saved ${cred.kind} credential to account ${C.b}@${body.account ?? 'you'}${C.x}`);
      foot('done.');
      say('');
      return;
    }
    bad(body.detail || body.error || `the server returned ${status}.`);
    if (status === 401) {
      cont();
      cont(`${C.dim}codes last 10 minutes. get a fresh command from the console.${C.x}`);
    }
    foot('nothing was connected.');
    say('');
    process.exit(1);
  } catch (e) {
    bad(`could not reach ${host}: ${e.message}`);
    foot('nothing was connected.');
    say('');
    process.exit(1);
  }
}

// Run only as a command, so a test can import checkHost without starting a run.
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    bad(e.message);
    process.exit(1);
  });
}
