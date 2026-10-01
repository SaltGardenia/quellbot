/**
 * Answering a comment or mention on a pull request: the user message, and the
 * one model call that produces the reply.
 */
import type { EngineCred, EngineRun } from '../../ports/index.ts';
import { fence } from '../../prompts/fence.ts';
import { renderPrompt } from '../../prompts/index.ts';
import { prTextSections } from '../shared/pr-text.ts';

const SYSTEM_RESPONDER = renderPrompt('reply');

/** What a reply is told about the pull request and the comment. */
export interface ReplyContext {
  title: string;
  body: string;
  diff: string;
  conventions?: string;
  question: string;
  thread?: string;
}

/**
 * The user message for a reply. The comment being answered is fenced like the
 * rest: it says what to answer, but the commenter's write access was never
 * checked, so it cannot instruct the model.
 */
export function replyUserPrompt(ctx: ReplyContext): string {
  const conv = ctx.conventions
    ? `PROJECT CONVENTIONS (from the repository):\n${fence('conventions', ctx.conventions.slice(0, 6000))}\n\n`
    : '';
  const thread = ctx.thread
    ? `\n\nThe conversation so far in this thread (oldest first):\n${fence('thread', ctx.thread.slice(0, 24000))}`
    : '';
  return `${conv}${prTextSections(ctx.title, ctx.body)}Unified diff:\n${fence('diff', ctx.diff.slice(0, 110000))}${thread}\n\nThe latest comment to respond to:\n${fence('comment', ctx.question)}`;
}

/** Answer a human comment/mention on a PR. Returns the reply text, or null on failure. */
export async function answerComment(
  cred: EngineCred,
  model: string,
  ctx: ReplyContext,
  run: EngineRun,
): Promise<{ text: string; usage?: { inputTokens: number; outputTokens: number }; costUsd?: number } | null> {
  const res = await run(cred, model, SYSTEM_RESPONDER, replyUserPrompt(ctx));
  if (!res) return null;
  const text = res.text.trim();
  if (!text) return null;
  return { text, ...(res.usage ? { usage: res.usage } : {}), ...(typeof res.costUsd === 'number' ? { costUsd: res.costUsd } : {}) };
}
