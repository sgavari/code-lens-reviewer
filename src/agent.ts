import type Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";
import { createTools, type ToolContext } from "./tools.js";
import type { PreviousComment, PullRequestInfo } from "./types.js";

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ReviewOptions {
  client: Anthropic;
  model: string;
  effort: Effort;
  maxTurns: number;
  pr: PullRequestInfo;
  ctx: ToolContext;
  extraInstructions: string;
  previousComments: PreviousComment[];
}

export interface ReviewResult {
  summary: string;
  /** False when the agent was cut off (turn limit, token limit, refusal) before its summary. */
  complete: boolean;
  stopReason: string | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
}

/** Models that accept the server-side `fallbacks` parameter. */
const SUPPORTS_FALLBACKS = /^claude-(opus-5|sonnet-5-5|fable-5)/;

/**
 * Run the review loop: Claude picks tools, the SDK's tool runner executes them and feeds
 * the results back, until Claude stops calling tools and writes the summary.
 * Inline comments accumulate in `ctx.comments` as a side effect of add_review_comment.
 */
export async function runReview(opts: ReviewOptions): Promise<ReviewResult> {
  const { client, ctx, pr } = opts;
  const runner = client.beta.messages.toolRunner(
    {
      model: opts.model,
      max_tokens: 20_000,
      max_iterations: opts.maxTurns,
      thread: false,
      // Each turn resends the conversation so far; caching makes the repeated part cheap.
      cache_control: { type: "ephemeral" },
      thinking: { type: "adaptive" },
      output_config: { effort: opts.effort },
      system: SYSTEM_PROMPT,
      tools: createTools(ctx),
      messages: [
        {
          role: "user",
          content: buildUserPrompt(pr, [...ctx.files.values()], opts.extraInstructions, opts.previousComments),
        },
      ],
      // Security-related diffs can trip a safety classifier; let the API retry on another model.
      ...(SUPPORTS_FALLBACKS.test(opts.model)
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
        : {}),
    },
  );

  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let summary = "";
  let stopReason: string | null = null;

  for await (const message of runner) {
    turns++;
    const u = message.usage;
    inputTokens += u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    outputTokens += u.output_tokens;
    stopReason = message.stop_reason;
    summary = message.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("\n")
      .trim();
  }

  const complete = stopReason === "end_turn" && summary !== "";
  return { summary: complete ? summary : "", complete, stopReason, turns, inputTokens, outputTokens };
}
