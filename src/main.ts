import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as core from "@actions/core";
import * as github from "@actions/github";
import Anthropic from "@anthropic-ai/sdk";
import { minimatch } from "minimatch";
import { EFFORT_LEVELS, runReview, type Effort } from "./agent.js";
import { chooseEvent, fetchChangedFiles, fetchPreviousComments, formatComment, parseVerdict, postReview } from "./github.js";
import type { PullRequestInfo, ReviewComment } from "./types.js";

function positiveInt(name: string): number {
  const raw = core.getInput(name, { required: true });
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`Input "${name}" must be a positive integer, got "${raw}"`);
  return n;
}

function effortInput(): Effort {
  const raw = core.getInput("effort", { required: true });
  const effort = EFFORT_LEVELS.find((e) => e === raw);
  if (!effort) throw new Error(`Input "effort" must be one of ${EFFORT_LEVELS.join(", ")}, got "${raw}"`);
  return effort;
}

async function warnIfNotAtHead(workspace: string, headSha: string): Promise<void> {
  let checkedOut: string;
  try {
    checkedOut = (await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: workspace })).stdout.trim();
  } catch {
    throw new Error("No git checkout found. Add an actions/checkout step before this action.");
  }
  if (checkedOut !== headSha) {
    core.warning(
      `The checkout is at ${checkedOut.slice(0, 7)}, not the PR head ${headSha.slice(0, 7)}, so file contents may not ` +
        "match the diff. Set `ref: ${{ github.event.pull_request.head.sha }}` on actions/checkout.",
    );
  }
}

async function run(): Promise<void> {
  const apiKey = core.getInput("anthropic-api-key", { required: true });
  core.setSecret(apiKey);
  const model = core.getInput("model", { required: true });
  const effort = effortInput();
  const maxTurns = positiveInt("max-turns");
  const maxComments = positiveInt("max-comments");
  const exclude = core.getMultilineInput("exclude");
  const submitVerdict = core.getBooleanInput("submit-verdict");
  const dryRun = core.getBooleanInput("dry-run");

  const prNumber = github.context.payload.pull_request?.number;
  if (!prNumber) throw new Error("This action must run on a pull_request event");

  const octokit = github.getOctokit(core.getInput("github-token", { required: true }));
  const { owner, repo } = github.context.repo;
  const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
  const pr: PullRequestInfo = {
    owner,
    repo,
    number: prNumber,
    title: data.title,
    body: data.body ?? "",
    baseRef: data.base.ref,
    headRef: data.head.ref,
    headSha: data.head.sha,
    author: data.user?.login ?? "unknown",
  };

  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  await warnIfNotAtHead(workspace, pr.headSha);

  const allFiles = await fetchChangedFiles(octokit, pr);
  const files = allFiles.filter((f) => !exclude.some((glob) => minimatch(f.path, glob, { dot: true })));
  core.info(`PR #${pr.number}: ${files.length} file(s) to review, ${allFiles.length - files.length} excluded`);
  if (files.length === 0) {
    core.info("Nothing to review.");
    return;
  }

  const comments: ReviewComment[] = [];
  const result = await runReview({
    client: new Anthropic({ apiKey }),
    model,
    effort,
    maxTurns,
    pr,
    extraInstructions: core.getInput("instructions"),
    previousComments: await fetchPreviousComments(octokit, pr),
    ctx: {
      workspace,
      files: new Map(files.map((f) => [f.path, f])),
      comments,
      maxComments,
      log: (msg) => core.info(`  → ${msg}`),
    },
  });
  core.info(`Finished after ${result.turns} turn(s), stop reason: ${result.stopReason}`);

  // An unfinished run with nothing recorded must not look like a clean review.
  if (!result.complete && comments.length === 0) {
    throw new Error(`The review did not finish (stop reason: ${result.stopReason}) and recorded no comments`);
  }

  const summary = result.complete
    ? result.summary
    : `⚠️ **This review is incomplete.** The agent stopped early (${result.stopReason}, ${result.turns} turns), ` +
      "so parts of the PR may not have been checked. The comments below were recorded before it stopped.";
  const verdict = parseVerdict(summary);
  const event = submitVerdict ? chooseEvent(verdict, comments) : "COMMENT";
  const footer =
    `<sub>${model} · ${result.turns} turns · ${result.inputTokens.toLocaleString("en-US")} input / ` +
    `${result.outputTokens.toLocaleString("en-US")} output tokens</sub>`;

  core.setOutput("verdict", verdict);
  core.setOutput("comment-count", comments.length);

  if (dryRun) {
    core.info(`\nDry run, nothing posted (event would be ${event}).\n\n${summary}\n`);
    for (const c of comments) core.info(`--- ${c.path}:${c.line}\n${formatComment(c)}\n`);
    return;
  }

  const posted = await postReview(octokit, pr, summary, comments, event, footer);
  if (posted.inlinePosted < comments.length) {
    core.warning("GitHub rejected the inline comments, so the findings were posted in the review body instead");
  }
  core.setOutput("review-url", posted.url ?? "");
  core.info(`Posted review with ${posted.inlinePosted} inline comment(s): ${posted.url}`);
}

run().catch((err: unknown) => {
  if (err instanceof Anthropic.AuthenticationError) {
    core.setFailed("Anthropic rejected the API key. Check the ANTHROPIC_API_KEY repository secret.");
  } else if (err instanceof Anthropic.RateLimitError) {
    core.setFailed("Anthropic rate limit reached. Re-run the job later.");
  } else {
    core.setFailed(err instanceof Error ? err : String(err));
  }
});
