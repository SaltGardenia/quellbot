/**
 * The shared shape every model "lane" (claude, codex) speaks. Keeping the
 * credential and result types loose (string kind) gives both lanes the exact
 * same call shape, so the plan, review, CI and reply paths take a runner-backed
 * EngineRun without knowing which lane it is.
 */
export interface EngineCred {
  kind: string; // claude: claude_oauth_token|anthropic_api_key ; codex: openai_api_key|chatgpt_token
  secret: string;
}

export interface EngineResult {
  text: string;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
}

/** One runner call shape shared by every lane. */
export type EngineRun = (
  cred: EngineCred,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  opts?: { timeoutMs?: number; effort?: string },
) => Promise<EngineResult | null>;
