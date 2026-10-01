/**
 * The logger: what a line looks like in each format, which levels get
 * through, and that a secret never reaches the output.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configureLogging, logger, parseLogFormat, parseLogLevel, type LogSettings } from '../src/shared/log.ts';

/** Capture every line written under the given settings. */
function capture(opts: Partial<LogSettings> = {}): Array<{ line: string; level: string }> {
  const lines: Array<{ line: string; level: string }> = [];
  configureLogging({ now: () => new Date('2026-09-30T12:00:00Z'), ...opts, write: (line, level) => lines.push({ line, level }) });
  return lines;
}

test.afterEach(() => configureLogging({}));

test('log: a text line carries the scope, and the level unless it is info', () => {
  const lines = capture();
  const log = logger('review');
  log.info('acme/api#12 reviewing');
  log.warn('delta compare failed', { err: new Error('502 Bad Gateway') });
  assert.deepEqual(
    lines.map((l) => l.line),
    ['[review] acme/api#12 reviewing', 'warn [review] delta compare failed err="502 Bad Gateway"'],
  );
  assert.deepEqual(
    lines.map((l) => l.level),
    ['info', 'warn'],
  );
});

test('log: LOG_FORMAT=json writes one JSON object per event', () => {
  const lines = capture({ format: 'json' });
  logger('ci').error('triage failed', { err: new Error('boom'), run: 7 });
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!.line), {
    ts: '2026-09-30T12:00:00.000Z',
    level: 'error',
    scope: 'ci',
    msg: 'triage failed',
    err: 'boom',
    run: 7,
  });
});

test('log: a field cannot overwrite the level, scope or message of a JSON line', () => {
  const lines = capture({ format: 'json' });
  logger('ci').info('ok', { level: 'error', scope: 'x', msg: 'forged' });
  assert.deepEqual(JSON.parse(lines[0]!.line), { ts: '2026-09-30T12:00:00.000Z', level: 'info', scope: 'ci', msg: 'ok' });
});

test('log: lines below the configured level are dropped', () => {
  const lines = capture({ level: 'warn' });
  const log = logger('build');
  log.debug('d');
  log.info('i');
  log.warn('w');
  log.error('e');
  assert.deepEqual(
    lines.map((l) => l.line),
    ['warn [build] w', 'error [build] e'],
  );
});

test('log: debug is off by default and on at LOG_LEVEL=debug', () => {
  const quiet = capture();
  logger('x').debug('hidden');
  assert.equal(quiet.length, 0);
  const loud = capture({ level: 'debug' });
  logger('x').debug('shown');
  assert.deepEqual(
    loud.map((l) => l.line),
    ['debug [x] shown'],
  );
});

test('log: secrets are redacted from the message and the fields, in both formats', () => {
  const token = 'ghs_abcdefghijklmnopqrstuvwxyz0123';
  for (const format of ['text', 'json'] as const) {
    const lines = capture({ format });
    logger('github').error(`push failed with ${token}`, { err: new Error(`401 for sk-ant-api03-ABCDEFGHIJKLMNOP`), token: 'plain-value' });
    const out = lines[0]!.line;
    assert.ok(!out.includes(token), `${format}: installation token redacted`);
    assert.ok(!out.includes('sk-ant-api03-ABCDEFGHIJKLMNOP'), `${format}: API key in an error redacted`);
    assert.ok(!out.includes('plain-value'), `${format}: a field named like a secret is dropped`);
    assert.match(out, /\[REDACTED\]/);
  }
});

test('log: a multi-line message stays on one line', () => {
  const lines = capture();
  logger('fatal').error('uncaughtException: Error: x\n    at f (a.ts:1:1)');
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.line.includes('\n'));
  assert.match(lines[0]!.line, /Error: x\\n {4}at f/);
});

test('log: the environment spellings of level and format', () => {
  assert.equal(parseLogLevel('DEBUG'), 'debug');
  assert.equal(parseLogLevel(' warn '), 'warn');
  assert.equal(parseLogLevel('verbose'), 'info');
  assert.equal(parseLogLevel(undefined), 'info');
  assert.equal(parseLogFormat('JSON'), 'json');
  assert.equal(parseLogFormat('pretty'), 'text');
  assert.equal(parseLogFormat(undefined), 'text');
});
