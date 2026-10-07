/**
 * Review rules: short checklists the reviewer gets only for the kinds of
 * files a review covers, so it looks harder at what tends to go wrong there
 * (a missing await in TypeScript, a race in Go, a migration that locks a
 * table) without one long prompt that lists every rule for every file.
 *
 * Each rule is a Markdown file in `prompts/rules/`:
 *
 *   ---
 *   name: concurrency
 *   purpose: Races, deadlocks and leaked workers in Go, Java and Rust.
 *   paths: **\/*.go, **\/*.java, **\/*.rs
 *   ---
 *   Concurrency (Go, Java and Rust):
 *   - ...
 *
 * `paths` is a comma-separated list of globs (the syntax of
 * src/domain/glob.ts). An optional `content` is a regular expression, matched
 * without regard to case, that one of a matching file's added lines must also
 * match: it is how a rule about what the code does (builds a query, runs a
 * command) stays out of reviews that do neither.
 *
 * The text is quellbot's own, so it goes into the review system prompt (the
 * `rules` variable of prompts/review.md), never into a fence. A rule has no
 * version of its own: it is part of the review prompt, so changing one bumps
 * the version of `review`, and the review snapshot, which renders every
 * rule, fails until that happens.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PROMPTS_DIR, PromptError, splitFrontmatter } from './index.ts';

export interface ReviewRule {
  name: string;
  /** One line on what the rule checks. */
  purpose: string;
  /** Globs; the rule applies to a file that matches any of them. */
  paths: string[];
  /** When set, a matching file must also add a line this matches. */
  content?: RegExp;
  /** The checklist itself, headed by the kind of code it is for. */
  body: string;
}

/** Load every rule in `dir`, sorted by name, failing on anything malformed. */
export function loadReviewRules(dir: string): ReviewRule[] {
  const rules: ReviewRule[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.md')) continue;
    const label = `rules/${file}`;
    const { fields, body } = splitFrontmatter(readFileSync(join(dir, file), 'utf8'), label);
    const name = fields.get('name') ?? '';
    const purpose = fields.get('purpose') ?? '';
    const paths = (fields.get('paths') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (name !== basename(file, '.md')) throw new PromptError(`${label}: frontmatter name "${name}" does not match the file name`);
    if (!purpose) throw new PromptError(`${label}: frontmatter needs a one-line purpose`);
    if (!paths.length) throw new PromptError(`${label}: frontmatter needs paths, a comma-separated list of globs`);
    if (!body) throw new PromptError(`${label}: the rule has no text`);
    // A rule is literal text: it is not a template, so a tag is a mistake.
    if (body.includes('{{')) throw new PromptError(`${label}: a rule is plain text and cannot hold a {{ tag`);
    const rule: ReviewRule = { name, purpose, paths, body };
    const content = fields.get('content');
    if (content !== undefined) {
      try {
        rule.content = new RegExp(content, 'i');
      } catch (e) {
        throw new PromptError(`${label}: content is not a valid regular expression (${(e as Error).message})`);
      }
    }
    rules.push(rule);
  }
  return rules;
}

let library: ReviewRule[] | undefined;

/** The rules quellbot ships, read once from `prompts/rules/`. */
export function reviewRules(): readonly ReviewRule[] {
  return (library ??= loadReviewRules(join(PROMPTS_DIR, 'rules')));
}

/**
 * The `rules` variable of the review prompt: the chosen rules under one
 * heading, or nothing when no rule applies. Rendered whole, with its own
 * trailing blank line, so the prompt reads the same without it.
 */
export function focusRulesBlock(rules: readonly ReviewRule[]): string {
  if (!rules.length) return '';
  return `FOCUS RULES (quellbot's checklists for the kinds of files in this review):\n\n${rules.map((r) => r.body).join('\n\n')}\n\n`;
}
