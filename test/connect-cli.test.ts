/**
 * The connect CLI's terminal behaviour, driven end to end against stub
 * binaries on PATH so no real credential is minted and no browser opens.
 *
 * Both cases here are regressions with teeth: a child that ignores SIGTERM used
 * to outlive the parent as an orphan holding the terminal, and output split at
 * an arbitrary pipe boundary used to print fragments and leak escape bytes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../packages/connect/index.js', import.meta.url));

/** A throwaway PATH entry holding stub `claude` and `open` binaries. */
function stubBin(claudeScript: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'qb-cli-test-'));
  writeFileSync(join(dir, 'open'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(dir, 'claude'), claudeScript);
  chmodSync(join(dir, 'open'), 0o755);
  chmodSync(join(dir, 'claude'), 0o755);
  return dir;
}

/**
 * Resolve once the CLI has printed something matching, so a test acts on the
 * child actually running rather than on a guess about how long it takes to
 * start. A fixed sleep here was flaky roughly one run in three.
 */
function waitForOutput(cli: ChildProcess, pattern: RegExp, ms = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`never printed ${pattern}; saw: ${seen.slice(0, 300)}`)), ms);
    const onData = (d: Buffer) => {
      seen += String(d);
      if (pattern.test(seen)) {
        clearTimeout(timer);
        cli.stdout?.off('data', onData);
        resolve(seen);
      }
    };
    cli.stdout?.on('data', onData);
  });
}

function runCli(bin: string): ChildProcess {
  return spawn(process.execPath, [CLI, 'claude', 'TEST-CODE', '--host', 'http://127.0.0.1:9'], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('ctrl+c kills a child that ignores SIGTERM instead of orphaning it', async () => {
  // Ignoring both signals is the case the first version of this got wrong: it
  // signalled and exited in the same tick, so the child outlived the parent.
  const bin = stubBin(
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\n' + 'trap "" INT TERM\necho "https://claude.ai/x"\nsleep 60\n',
  );
  try {
    const cli = runCli(bin);
    const exited = new Promise<number>((r) => cli.on('close', (c) => r(c ?? -1)));
    // Only interrupt once the stub has really started and is sleeping.
    await waitForOutput(cli, /claude\.ai\/x/);
    cli.kill('SIGINT');
    const code = await Promise.race([exited, new Promise<number>((r) => setTimeout(() => r(-999), 9000))]);
    assert.notEqual(code, -999, 'the CLI exits rather than hanging on a child that ignores SIGTERM');
    assert.equal(code, 130, 'SIGINT keeps its own exit status');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('a line split across pipe chunks prints once, whole, with no escape bytes', async () => {
  // The URL and an escape sequence are deliberately cut in half by a flush,
  // which is exactly what an arbitrary pipe boundary does.
  const bin = stubBin(
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\n' +
      [
        "printf 'Open this: https://claude'",
        'sleep 0.3',
        "printf '.ai/oauth?x=1\\n'",
        "printf '\\033[1mBol'",
        'sleep 0.3',
        "printf 'd line\\033[0m\\n'",
        "printf 'Token: sk-ant-oat01-STUBVALUE\\n'",
        '',
      ].join('\n'),
  );
  try {
    const cli = runCli(bin);
    let out = '';
    cli.stdout!.on('data', (d) => {
      out += String(d);
    });
    await new Promise((r) => cli.on('close', r));

    assert.match(out, /Open this: https:\/\/claude\.ai\/oauth\?x=1/, 'the split URL is rejoined');
    assert.match(out, /Bold line/, 'text split inside an escape sequence is rejoined');
    assert.doesNotMatch(out, /\[1m|\[0m/, 'no escape bytes leak into the frame');
    assert.equal(out.match(/oauth\?x=1/g)?.length, 2, 'once from the echo, once from the opened-in-browser note');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('an unterminated stdout line is not spliced onto a stderr write', async () => {
  // stdout opens a line and pauses; stderr writes a whole line in the gap. With
  // one shared buffer the two concatenate into a single record, corrupting the
  // URL we are about to open and the token we are about to capture.
  const bin = stubBin(
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\n' +
      [
        "printf 'Open this: https://claude.ai/oauth'",
        "printf 'warming up\\n' >&2",
        'sleep 0.3',
        "printf '?code=REAL\\n'",
        "printf 'Token: sk-ant-oat01-'",
        "printf 'background noise\\n' >&2",
        'sleep 0.3',
        "printf 'REALTOKEN\\n'",
        '',
      ].join('\n'),
  );
  try {
    const cli = runCli(bin);
    let out = '';
    cli.stdout!.on('data', (d) => {
      out += String(d);
    });
    await new Promise((r) => cli.on('close', r));

    assert.match(out, /https:\/\/claude\.ai\/oauth\?code=REAL/, 'the stdout URL survives an interleaved stderr write');
    assert.doesNotMatch(out, /oauth.*warming up|warming up.*code=REAL/, 'the two streams are never spliced into one record');
    assert.match(out, /sk-ant-oat01-REALTOKEN/, 'the token survives too');
    assert.match(out, /warming up/, 'stderr is still shown');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

/**
 * Run the CLI to completion with a Fly token in the env, so nothing is minted.
 * `live.out` holds the output so far, for checks made while it is running.
 */
function runToEnd(args: string[], env: Record<string, string> = {}, live = { out: '' }): Promise<{ code: number; out: string }> {
  const { QUELLBOT_HOST: _drop, ...base } = process.env;
  const cli = spawn(process.execPath, [CLI, 'fly', 'TEST-CODE', ...args], {
    env: { ...base, FLY_API_TOKEN: 'FlyV1 stub', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  cli.stdout!.on('data', (d) => {
    live.out += String(d);
  });
  return new Promise((r) => cli.on('close', (c) => r({ code: c ?? -1, out: live.out })));
}

test('with no --host and no QUELLBOT_HOST it stops and says where to find the command', async () => {
  const { code, out } = await runToEnd([]);
  assert.equal(code, 1);
  assert.match(out, /no quellbot host given/);
  assert.match(out, /quellbot console, under Connections/);
  assert.doesNotMatch(out, /sending the credential/, 'nothing is sent anywhere');
  assert.doesNotMatch(out, /quellbot\.dev/, 'there is no fallback host');
});

test('a plain http host that is not this machine is refused before anything is sent', async () => {
  const { code, out } = await runToEnd(['--host', 'http://quellbot.example.com']);
  assert.equal(code, 1);
  assert.match(out, /refusing to send a credential to http:\/\/quellbot\.example\.com/);
  assert.doesNotMatch(out, /sending the credential/);
});

test('the credential goes only to the named host, which is printed before it is sent', async () => {
  const live = { out: '' };
  const seen: Array<{ auth: string | undefined; body: string; announced: boolean }> = [];
  let announce = '';
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += String(d);
    });
    req.on('end', async () => {
      // Withhold the response until the destination has been printed. A CLI
      // that only printed it after hearing back would never print it here, so
      // this proves the line came before the send, not before the reply. (The
      // wait covers stdout and the socket reaching this process in either order.)
      const until = Date.now() + 5000;
      while (!live.out.includes(announce) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      seen.push({ auth: req.headers['authorization'], body, announced: live.out.includes(announce) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ account: 'octocat' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  announce = `sending the credential to http://127.0.0.1:${port}`;
  try {
    // Through the environment variable this time, with a trailing slash to tidy.
    const { code, out } = await runToEnd([], { QUELLBOT_HOST: `http://127.0.0.1:${port}/` }, live);
    assert.equal(code, 0, out);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.announced, 'the destination was printed before the server replied');
    assert.equal(seen[0]!.auth, 'Bearer TEST-CODE');
    assert.deepEqual(JSON.parse(seen[0]!.body), { kind: 'fly', secret: 'FlyV1 stub' });
  } finally {
    server.close();
  }
});

test('a Codex login that needs device-code authorization says how to turn it on', async () => {
  // Codex exits early when the ChatGPT account has device-code sign-in off, and
  // only says so in passing. The CLI spots that line and explains the fix.
  const bin = mkdtempSync(join(tmpdir(), 'qb-cli-test-'));
  writeFileSync(join(bin, 'open'), '#!/bin/sh\nexit 0\n');
  writeFileSync(
    join(bin, 'codex'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\necho "Enable device code authorization for Codex in ChatGPT Security Settings"\nexit 1\n',
  );
  chmodSync(join(bin, 'open'), 0o755);
  chmodSync(join(bin, 'codex'), 0o755);
  const { OPENAI_API_KEY: _key, ...base } = process.env;
  try {
    const cli = spawn(process.execPath, [CLI, 'codex', 'TEST-CODE', '--host', 'http://127.0.0.1:9'], {
      env: { ...base, PATH: `${bin}:${process.env['PATH']}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    cli.stdout!.on('data', (d) => {
      out += String(d);
    });
    cli.stderr!.on('data', (d) => {
      out += String(d);
    });
    const code = await new Promise<number>((r) => cli.on('close', (c) => r(c ?? -1)));
    assert.equal(code, 1, out);
    assert.match(out, /ChatGPT needs device-code authorization enabled/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
