/**
 * Generates docs/configure/quellbot-yml.md, the `.github/quellbot.yml`
 * reference, so the page can never drift from the code.
 *
 * Two sources, each for what it is the truth of:
 *   - src/config/schema.ts (DEFAULT_CONFIG) is what the server actually uses,
 *     so every default and the example file come from it.
 *   - docs/schemas/quellbot-config.schema.json carries the descriptions,
 *     bounds and deprecations, and is what editors validate against.
 * test/docs-config-reference.test.ts fails when the page is stale or when the
 * two sources disagree about which keys exist or what their defaults are.
 *
 *   pnpm docs:config-reference          rewrite the page
 *   pnpm docs:config-reference --check  exit 1 if the page is stale
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';

export const SCHEMA_PATH = fileURLToPath(new URL('../docs/schemas/quellbot-config.schema.json', import.meta.url));
export const PAGE_PATH = fileURLToPath(new URL('../docs/configure/quellbot-yml.md', import.meta.url));

export interface SchemaNode {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  default?: unknown;
  description?: string;
  deprecated?: boolean;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
}

export function readSchema(path = SCHEMA_PATH): SchemaNode {
  return JSON.parse(readFileSync(path, 'utf8')) as SchemaNode;
}

/** Every setting in the schema, flattened to dotted paths, in file order. */
export function schemaLeaves(node: SchemaNode, prefix = ''): Array<[string, SchemaNode]> {
  const out: Array<[string, SchemaNode]> = [];
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (child.type === 'object' && child.properties) out.push(...schemaLeaves(child, path));
    else out.push([path, child]);
  }
  return out;
}

/** The value DEFAULT_CONFIG holds at a dotted path, or undefined when it has none. */
export function defaultAt(path: string): unknown {
  let cur: unknown = DEFAULT_CONFIG;
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Schema text as Markdown that renders literally: no stray tags or emphasis. */
const prose = (s: string): string => esc(s).replace(/([*_`[\]])/g, '\\$1');
const code = (v: unknown): string => `<code>${esc(typeof v === 'string' ? v : JSON.stringify(v))}</code>`;
const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function typeOf(node: SchemaNode): string {
  if (node.const !== undefined) return `exactly ${code(node.const)}`;
  if (node.enum) return `one of ${node.enum.map(code).join(', ')}`;
  if (node.type === 'array') return `list of ${node.items?.type ?? 'value'}s`;
  if (node.type === 'boolean') return `${code(true)} or ${code(false)}`;
  return node.type ?? 'any';
}

function limitsOf(node: SchemaNode): string {
  const parts: string[] = [];
  if (node.minimum !== undefined && node.maximum !== undefined) parts.push(`${node.minimum} to ${node.maximum}`);
  if (node.minLength !== undefined && node.maxLength !== undefined) {
    parts.push(`${node.minLength} to ${count(node.maxLength, 'character', 'characters')}`);
  } else if (node.maxLength !== undefined) parts.push(`up to ${count(node.maxLength, 'character', 'characters')}`);
  if (node.pattern) parts.push(`matches ${code(node.pattern)}`);
  if (node.minItems !== undefined && node.maxItems !== undefined) {
    parts.push(`${node.minItems} to ${count(node.maxItems, 'entry', 'entries')}`);
  } else if (node.maxItems !== undefined) parts.push(`at most ${count(node.maxItems, 'entry', 'entries')}`);
  if (node.items) {
    const each = limitsOf(node.items);
    if (each) parts.push(`each ${each}`);
  }
  return parts.join(', ');
}

function defaultOf(path: string): string {
  const value = defaultAt(path);
  if (value === undefined || value === null) return 'not set';
  if (Array.isArray(value)) return value.length === 0 ? 'empty list' : value.map(code).join(' ');
  if (value === '') return 'empty';
  return code(value);
}

function renderKey(path: string, node: SchemaNode, heading = '###'): string {
  const badge = node.deprecated ? ' <Badge type="warning" text="deprecated" />' : '';
  // A retired key has no default worth showing: the server ignores it.
  const facts: Array<[string, string]> = [['Type', typeOf(node)]];
  if (!node.deprecated) facts.push(['Default', defaultOf(path)]);
  const limits = limitsOf(node);
  if (limits) facts.push(['Limits', limits]);
  const row = facts.map(([k, v]) => `<span><b>${k}</b>${v}</span>`).join('');
  const lines = [`${heading} \`${path}\`${badge}`, '', `<div class="qb-key">${row}</div>`, ''];
  if (node.description) lines.push(prose(node.description), '');
  return lines.join('\n');
}

/** The example file: every current default, as YAML a reader can copy. */
function exampleFile(): string {
  const prune = (v: unknown): unknown => {
    if (Array.isArray(v) || typeof v !== 'object' || v === null) return v;
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) if (child !== null) out[k] = prune(child);
    return out;
  };
  return stringify(prune(DEFAULT_CONFIG), { lineWidth: 0 }).trimEnd();
}

export function renderConfigReference(schema: SchemaNode = readSchema()): string {
  const out: string[] = [
    '---',
    'title: quellbot.yml reference',
    'description: Every key in .github/quellbot.yml, its type, default and limits.',
    'editLink: false',
    'outline: 2',
    '---',
    '',
    '<!-- Generated by scripts/docs-config-reference.ts from src/config/schema.ts and',
    '     docs/schemas/quellbot-config.schema.json. Do not edit this file by hand:',
    '     change the sources, then run `pnpm docs:config-reference`. -->',
    '',
    '# quellbot.yml reference',
    '',
    'A repository can tune quellbot with a file at `.github/quellbot.yml`. ' +
      'Every key is optional except `version`, and a file with only `version: 1` gives you the defaults below.',
    '',
    prose(schema.description ?? ''),
    '',
    '::: tip Editor support',
    'Point your editor at [the JSON Schema](https://github.com/abdulmunimjemal/quellbot/blob/main/docs/schemas/quellbot-config.schema.json) ' +
      'to get completion and inline errors while you write the file.',
    ':::',
    '',
    '## The file and the console',
    '',
    'A few choices can be made both here and in the console. For each of them the rule is the same: ' +
      '**the file on the default branch wins for its repository, and the console sets the default** ' +
      'for every repository whose file leaves the key out. The file is reviewed and versioned like code, ' +
      'so a choice written down here holds whatever the console says. Leave the key out to let the console decide.',
    '',
    '| Key | The console setting it wins over |',
    '| --- | --- |',
    '| [`issues.labeling.enabled`](#issues-labeling-enabled) | Triggers, **Triage labels on new issues** |',
    '| [`run.modelTier`](#run-modeltier) | The Claude model under Connections, **Model lane**, or Repositories, **Configure**, for plans and builds |',
    '',
    'Everything else lives in one place only. What starts work (the opening slugs, slug triggers and auto-build) is set in the console; ' +
      'the rest of this page is set in the file. A repository switched off in the console runs nothing, whatever its file says.',
    '',
    '## The whole file, with every default',
    '',
    '```yaml [.github/quellbot.yml]',
    exampleFile(),
    '```',
    '',
  ];

  for (const [key, node] of Object.entries(schema.properties ?? {})) {
    if (node.type !== 'object' || !node.properties) {
      out.push(renderKey(key, node, '##'));
      continue;
    }
    out.push(`## \`${key}\``, '');
    if (node.description) out.push(prose(node.description), '');
    const leaves = schemaLeaves(node, key);
    // Current keys first; retired ones sink to the end of their section.
    const ordered = [...leaves.filter(([, n]) => !n.deprecated), ...leaves.filter(([, n]) => n.deprecated)];
    for (const [path, leaf] of ordered) out.push(renderKey(path, leaf));
  }
  return (
    out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = renderConfigReference();
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(PAGE_PATH, 'utf8');
    } catch {
      // missing counts as stale
    }
    if (current !== page) {
      console.error('docs/configure/quellbot-yml.md is stale. Run `pnpm docs:config-reference` and commit the result.');
      process.exit(1);
    }
    console.log('docs/configure/quellbot-yml.md is up to date.');
  } else {
    writeFileSync(PAGE_PATH, page);
    console.log('wrote docs/configure/quellbot-yml.md');
  }
}
