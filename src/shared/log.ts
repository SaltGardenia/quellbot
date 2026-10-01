/**
 * A small levelled logger: debug, info, warn and error, one line per event.
 *
 * Every line goes through the secret redaction in redact.ts first, so a token
 * that ends up in an error message never reaches the log. Text is the default
 * (`warn [review] acme/api#12 skipped: ...`); with `LOG_FORMAT=json` each line
 * is one JSON object for a log pipeline to parse.
 *
 * The level and format are set once at boot by the composition root, which
 * reads them from the environment with the rest of the settings. Until then
 * (in tests, in scripts) the logger writes text at info.
 */
import { redactDeep, redactString } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFormat = 'text' | 'json';

/** Extra facts about an event. An Error value is logged as its message. */
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export interface LogSettings {
  level: LogLevel;
  format: LogFormat;
  /** Where a finished line goes. The console by default; tests capture it. */
  write: (line: string, level: LogLevel) => void;
  now: () => Date;
}

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

function consoleWrite(line: string, level: LogLevel): void {
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

const DEFAULTS: LogSettings = { level: 'info', format: 'text', write: consoleWrite, now: () => new Date() };
let settings: LogSettings = { ...DEFAULTS };

/** Set the level, format or sink for every logger. Unset fields keep their defaults. */
export function configureLogging(next: Partial<LogSettings>): void {
  settings = { ...DEFAULTS, ...next };
}

/** A log level from the environment's spelling, or info for anything else. */
export function parseLogLevel(raw: string | undefined): LogLevel {
  const v = raw?.trim().toLowerCase();
  return v === 'debug' || v === 'info' || v === 'warn' || v === 'error' ? v : 'info';
}

/** A log format from the environment's spelling: json, or text for anything else. */
export function parseLogFormat(raw: string | undefined): LogFormat {
  return raw?.trim().toLowerCase() === 'json' ? 'json' : 'text';
}

/** An Error becomes its message; everything else is left for redaction. */
function plain(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) out[k] = v instanceof Error ? v.message : v;
  return out;
}

/** A field value as text for the text format: strings bare, the rest as JSON. */
function show(v: unknown): string {
  if (typeof v === 'string') return /[\s"=]/.test(v) ? JSON.stringify(v) : v;
  if (typeof v === 'bigint') return String(v);
  return JSON.stringify(v) ?? String(v);
}

/** Keep an event on one line: a newline inside a message would split it in two. */
function oneLine(s: string): string {
  return s.replace(/\r?\n/g, '\\n');
}

function emit(scope: string, level: LogLevel, msg: string, fields: LogFields | undefined): void {
  if (RANK[level] < RANK[settings.level]) return;
  const text = redactString(msg);
  const extra = fields ? (redactDeep(plain(fields)) as LogFields) : undefined;
  let line: string;
  if (settings.format === 'json') {
    const record: LogFields = { ts: settings.now().toISOString(), level, scope, msg: text };
    // A field never overwrites the four the line is built on.
    for (const [k, v] of Object.entries(extra ?? {})) if (!(k in record)) record[k] = v;
    line = JSON.stringify(record, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
  } else {
    const tail = extra
      ? Object.entries(extra)
          .map(([k, v]) => ` ${k}=${show(v)}`)
          .join('')
      : '';
    line = oneLine(`${level === 'info' ? '' : `${level} `}[${scope}] ${text}${tail}`);
  }
  settings.write(line, level);
}

/** A logger whose lines are tagged with `scope`, such as `review` or `ci`. */
export function logger(scope: string): Logger {
  return {
    debug: (msg, fields) => emit(scope, 'debug', msg, fields),
    info: (msg, fields) => emit(scope, 'info', msg, fields),
    warn: (msg, fields) => emit(scope, 'warn', msg, fields),
    error: (msg, fields) => emit(scope, 'error', msg, fields),
  };
}
