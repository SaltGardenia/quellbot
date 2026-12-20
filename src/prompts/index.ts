/**
 * Every prompt quellbot sends lives in a Markdown file under `prompts/`, and
 * this module is the only thing that reads them. See `prompts/README.md` for
 * the layout.
 *
 * The template language is deliberately tiny, so a prompt stays readable as
 * plain text:
 *   {{name}}                    substitute a variable
 *   {{> partial}}               include `prompts/_partials/partial.md`
 *   {{> partial key="value"}}   include a partial with its own arguments
 *
 * Anything that would silently send the model a broken prompt is a hard
 * error instead: a missing variable, an unknown partial, a partial cycle, a
 * malformed tag, or bad frontmatter. Files are read once, and every partial
 * reference is checked at load, so a broken prompt fails at boot rather than
 * on the first run that needs it.
 *
 * Substitution is single pass: a variable's value is inserted as-is and never
 * scanned for tags, so untrusted text that happens to contain `{{x}}` cannot
 * pull in a partial or another variable.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMENT_STYLES, type CommentStyle } from '../config/schema.ts';

/** Every prompt file quellbot ships. A test keeps this list and `prompts/` in step. */
export const PROMPT_NAMES = [
  'review',
  'review-synth',
  'reply',
  'resolve-threads',
  'ci-triage',
  'issue-labels',
  'plan',
  'release-notes',
  'build',
] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];

export type PromptVars = Readonly<Record<string, string | number>>;

/** The frontmatter every prompt and partial file starts with. */
export interface PromptMeta {
  name: string;
  /** Bumped on every wording change, so a run can say which prompt it used. */
  version: number;
  /** One line on what the prompt is for. */
  purpose: string;
}

export interface PromptLibrary {
  render(name: string, vars?: PromptVars): string;
  meta(name: string): PromptMeta;
  /** The loaded prompt names (partials excluded), sorted. */
  names(): string[];
  /** The text of one writing style from `styles/`. Throws on an unknown style. */
  style(name: string): string;
  /** The loaded writing style names, sorted. */
  styles(): string[];
}

interface Template extends PromptMeta {
  body: string;
}

// One tag: `{{name}}`, `{{> name}}` or `{{> name key="value" ...}}`.
const TAG = /\{\{\s*(>\s*)?([A-Za-z][\w-]*)((?:\s+[A-Za-z]\w*="[^"]*")*)\s*\}\}/g;
const ARG = /([A-Za-z]\w*)="([^"]*)"/g;
// Deep enough for any sane nesting, shallow enough to stop a cycle quickly.
const MAX_DEPTH = 8;

export class PromptError extends Error {
  override name = 'PromptError';
}

/**
 * Split a file into its frontmatter fields (`key: value`, one per line) and
 * its body, without the body's leading blank lines and trailing space. `file`
 * names it in errors.
 */
export function splitFrontmatter(text: string, file: string): { fields: Map<string, string>; body: string } {
  const src = text.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!match) throw new PromptError(`${file}: missing the --- frontmatter block`);
  const fields = new Map<string, string>();
  for (const line of match[1]!.split('\n')) {
    if (!line.trim()) continue;
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!kv) throw new PromptError(`${file}: unreadable frontmatter line "${line}"`);
    fields.set(kv[1]!, kv[2]!.trim());
  }
  return { fields, body: match[2]!.replace(/^\n+/, '').trimEnd() };
}

/** Split a file into its frontmatter and body, and check both. `file` names it in errors. */
export function parsePromptFile(text: string, file: string): Template {
  const { fields, body } = splitFrontmatter(text, file);
  const name = fields.get('name') ?? '';
  const version = Number(fields.get('version'));
  const purpose = fields.get('purpose') ?? '';
  if (!name) throw new PromptError(`${file}: frontmatter needs a name`);
  if (!Number.isInteger(version) || version < 1)
    throw new PromptError(`${file}: frontmatter needs a version that is a whole number from 1`);
  if (!purpose) throw new PromptError(`${file}: frontmatter needs a one-line purpose`);
  // Anything that opens like a tag but did not parse as one is a typo, never
  // literal text: fail rather than send the model a stray `{{`.
  const stray = body.replace(TAG, '').indexOf('{{');
  if (stray !== -1) throw new PromptError(`${file}: malformed tag near "${body.replace(TAG, '').slice(stray, stray + 30)}"`);
  for (const m of body.matchAll(TAG)) {
    if (!m[1] && m[3]!.trim()) throw new PromptError(`${file}: only a partial takes arguments, not the variable "${m[2]}"`);
  }
  return { name, version, purpose, body };
}

function parseArgs(raw: string): Record<string, string> {
  const args: Record<string, string> = {};
  for (const m of raw.matchAll(ARG)) args[m[1]!] = m[2]!;
  return args;
}

/**
 * Render one template body. Partials see the caller's variables plus their
 * own arguments (arguments win). Exported for the loader tests.
 */
export function renderTemplate(
  body: string,
  vars: PromptVars,
  partials: ReadonlyMap<string, string>,
  label = 'template',
  depth = 0,
): string {
  if (depth > MAX_DEPTH) throw new PromptError(`${label}: partials nest too deep (is there a cycle?)`);
  return body.replace(TAG, (_tag, partial: string | undefined, name: string, rawArgs: string) => {
    if (partial) {
      const inner = partials.get(name);
      if (inner === undefined) throw new PromptError(`${label}: unknown partial "${name}"`);
      return renderTemplate(inner, { ...vars, ...parseArgs(rawArgs) }, partials, `${label} > ${name}`, depth + 1);
    }
    if (rawArgs.trim()) throw new PromptError(`${label}: only a partial takes arguments, not the variable "${name}"`);
    const value = vars[name];
    if (value === undefined) throw new PromptError(`${label}: missing variable "${name}"`);
    return String(value);
  });
}

/** Every partial a body references, directly. */
function partialRefs(body: string): string[] {
  return [...body.matchAll(TAG)].filter((m) => m[1]).map((m) => m[2]!);
}

/**
 * Load every prompt in `dir`, its `_partials/` and its writing styles in
 * `styles/` (optional), and check every partial reference.
 */
export function loadPromptLibrary(dir: string): PromptLibrary {
  const read = (sub: string): Map<string, Template> => {
    const out = new Map<string, Template>();
    const path = join(dir, sub);
    if (sub === 'styles' && !existsSync(path)) return out;
    for (const file of readdirSync(path).sort()) {
      if (!file.endsWith('.md') || file === 'README.md') continue;
      const t = parsePromptFile(readFileSync(join(path, file), 'utf8'), join(sub, file));
      if (t.name !== basename(file, '.md'))
        throw new PromptError(`${join(sub, file)}: frontmatter name "${t.name}" does not match the file name`);
      out.set(t.name, t);
    }
    return out;
  };
  const prompts = read('.');
  const partialTemplates = read('_partials');
  const partials = new Map([...partialTemplates].map(([k, t]) => [k, t.body]));

  // Fail at load on an unknown partial or a cycle, whatever the variables.
  const check = (label: string, body: string, seen: string[]): void => {
    for (const ref of partialRefs(body)) {
      const inner = partials.get(ref);
      if (inner === undefined) throw new PromptError(`${label}: unknown partial "${ref}"`);
      if (seen.includes(ref)) throw new PromptError(`${label}: partial cycle ${[...seen, ref].join(' > ')}`);
      check(label, inner, [...seen, ref]);
    }
  };
  for (const [name, t] of prompts) check(name, t.body, []);
  for (const [name, body] of partials) check(`_partials/${name}`, body, [name]);

  // A style is inserted as a variable's value, so it is plain text: a tag in
  // it would reach the model as a literal `{{`.
  const styles = read('styles');
  for (const [name, t] of styles) {
    if (t.body.includes('{{')) throw new PromptError(`styles/${name}.md: a writing style is plain text and cannot hold a {{ tag`);
  }

  const get = (name: string): Template => {
    const t = prompts.get(name);
    if (!t) throw new PromptError(`unknown prompt "${name}"`);
    return t;
  };
  return {
    render: (name, vars = {}) => renderTemplate(get(name).body, vars, partials, name),
    meta: (name) => {
      const { body: _body, ...meta } = get(name);
      return meta;
    },
    names: () => [...prompts.keys()].sort(),
    style: (name) => {
      const t = styles.get(name);
      if (!t) throw new PromptError(`unknown writing style "${name}"`);
      return t.body;
    },
    styles: () => [...styles.keys()].sort(),
  };
}

/** The repository's `prompts/` directory (a sibling of `src/`, also in the image). */
export const PROMPTS_DIR = fileURLToPath(new URL('../../prompts/', import.meta.url));

let library: PromptLibrary | undefined;
function lib(): PromptLibrary {
  return (library ??= loadPromptLibrary(PROMPTS_DIR));
}

/**
 * Render one of quellbot's prompts in a writing style (`comments.style`,
 * 'plain' unless the repository chose another). The style fills the
 * `writingStyle` variable of the `writing-style` partial. Throws on a missing
 * variable.
 */
export function renderPrompt(name: PromptName, vars: PromptVars = {}, style: CommentStyle = 'plain'): string {
  return lib().render(name, { ...vars, writingStyle: lib().style(style) });
}

/**
 * A system prompt rendered once for every writing style, at load, so a broken
 * prompt in any style stops the server at boot rather than on the first
 * repository that picks it.
 */
export function promptPerStyle(render: (style: CommentStyle) => string): Readonly<Record<CommentStyle, string>> {
  return Object.fromEntries(COMMENT_STYLES.map((s) => [s, render(s)])) as Record<CommentStyle, string>;
}

/** A prompt's name, version and purpose. */
export function promptMeta(name: PromptName): PromptMeta {
  return lib().meta(name);
}

/**
 * A short stamp such as `review@1`, for run records and comment footers so a
 * result can be traced to the exact prompt wording that produced it.
 */
export function promptStamp(name: PromptName): string {
  const { version } = promptMeta(name);
  return `${name}@${version}`;
}

/**
 * Stamps as a comment footer names them, such as "prompt `review@3`". A
 * comment several prompts wrote names each of them; none gives ''.
 */
export function promptNote(stamps: readonly string[]): string {
  return stamps.length ? `prompt ${stamps.map((s) => `\`${s}\``).join(' + ')}` : '';
}
