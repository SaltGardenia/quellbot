/**
 * Reading a model's JSON reply. Models are asked for one bare JSON object and
 * mostly comply, but now and then the object comes wrapped in a code fence or
 * prose, or with small faults that JSON.parse rejects: a raw newline or tab
 * inside a string (a multi-line suggestion is the usual culprit), a trailing
 * comma, an escape JSON does not know such as \'. Each of those used to cost a
 * whole review, so every place that parses model JSON goes through here: the
 * reply is extracted, repaired if it has to be, and when it is still unusable
 * the model is asked once more, strictly, before the caller gives up.
 */
import type { EngineCred, EngineResult, EngineRun } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';

const log = logger('model-json');

// How many `{` positions to try before deciding the reply holds no object. A
// reply that opens with prose can mention braces before the real object.
const MAX_CANDIDATES = 20;

/**
 * Parse the first JSON object in a model's reply, tolerating the faults models
 * commonly make. Returns null when no object can be recovered.
 */
export function parseModelJson(text: string): Record<string, unknown> | null {
  // A fenced block is the model telling us where the JSON is, so look there first.
  for (const area of [...fencedBlocks(text), text]) {
    let from = area.indexOf('{');
    for (let tries = 0; from >= 0 && tries < MAX_CANDIDATES; tries++) {
      const raw = balancedObject(area, from);
      if (raw) {
        const value = tryParse(raw) ?? tryParse(repairJson(raw));
        if (value) return value;
      }
      from = area.indexOf('{', from + 1);
    }
  }
  return null;
}

/** The contents of every ``` fenced block in the text, in order. */
function fencedBlocks(text: string): string[] {
  return [...text.matchAll(/```[\w-]*[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);
}

function tryParse(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The balanced `{...}` starting at `start`, skipping braces inside strings, or null if it never closes. */
function balancedObject(text: string, start: number): string | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

const CONTROL_ESCAPES: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
const VALID_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);

/**
 * Fix the faults JSON.parse rejects but whose meaning is plain: control
 * characters written raw inside a string are escaped, an escape JSON does not
 * define keeps its backslash as a literal one (\' becomes a quote), and a comma
 * right before a closing bracket or brace is dropped. Text outside strings is
 * otherwise left alone, so a reply that is broken in some other way still fails.
 */
export function repairJson(raw: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (inStr) {
      if (c === '\\') {
        const next = raw[i + 1];
        if (next !== undefined && VALID_ESCAPES.has(next)) {
          out += c + next;
          i++;
        } else if (next === "'") {
          out += "'";
          i++;
        } else out += '\\\\'; // a stray backslash: keep it as a literal one
      } else if (c === '"') {
        inStr = false;
        out += c;
      } else if (c < ' ') out += CONTROL_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
      else out += c;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === ',' && /^\s*[}\]]/.test(raw.slice(i + 1))) {
      // a trailing comma: drop it
    } else out += c;
  }
  return out;
}

/** Appended to the user message on the one retry, when the first reply could not be used. */
const STRICT_JSON =
  '\n\nIMPORTANT: Respond with ONLY the JSON object described in the system prompt. No prose, no preamble, no code fences. Your entire reply must start with { and end with }. Escape every newline, tab and quote inside a string value.';

/** What askForJson returns: the accepted value, and the usage and cost of every call it made. */
export interface JsonAnswer<T> {
  value: T;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
}

/**
 * Ask the model for a JSON object and hand back the value `accept` makes of it.
 * `accept` checks the shape and returns null when the object is not what the
 * prompt asked for. When the reply cannot be parsed, or `accept` refuses it,
 * the model is asked once more, strictly, for the JSON alone. Returns null when
 * the model is unreachable or the retry is unusable too; the caller decides
 * what that means. Usage and cost add up both calls, since both were paid for.
 */
export async function askForJson<T>(
  run: EngineRun,
  cred: EngineCred,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  accept: (value: Record<string, unknown>) => T | null,
  what: string,
): Promise<JsonAnswer<T> | null> {
  const calls: EngineResult[] = [];
  const attempt = async (user: string): Promise<T | null> => {
    const res = await run(cred, model, systemPrompt, user);
    if (!res) return null;
    calls.push(res);
    const parsed = parseModelJson(res.text);
    return parsed ? accept(parsed) : null;
  };

  let value = await attempt(userPrompt);
  if (value === null) {
    if (!calls.length) return null; // the model was not reached: retrying will not help
    const first = calls[0]!.text;
    log.warn(`${what}: no usable JSON (len=${first.length}), retrying strict: ${first.slice(0, 120)}`);
    value = await attempt(userPrompt + STRICT_JSON);
    if (value === null) {
      const last = calls[calls.length - 1]!.text;
      log.error(`${what}: still no usable JSON after the retry (len=${last.length}): ${last.slice(0, 160)}`);
      return null;
    }
  }
  return { value, ...totals(calls) };
}

/** The summed usage and cost of the calls, leaving out what no call reported. */
function totals(calls: EngineResult[]): Omit<JsonAnswer<never>, 'value'> {
  const withUsage = calls.filter((c) => c.usage);
  const withCost = calls.filter((c) => typeof c.costUsd === 'number');
  return {
    ...(withUsage.length
      ? {
          usage: {
            inputTokens: withUsage.reduce((a, c) => a + c.usage!.inputTokens, 0),
            outputTokens: withUsage.reduce((a, c) => a + c.usage!.outputTokens, 0),
          },
        }
      : {}),
    ...(withCost.length ? { costUsd: withCost.reduce((a, c) => a + c.costUsd!, 0) } : {}),
  };
}
