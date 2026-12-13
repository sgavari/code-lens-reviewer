import type { getOctokit } from "@actions/github";
import { parseCommentableLines } from "./diff.js";
import type { ChangedFile, PreviousComment, PullRequestInfo, ReviewComment, Severity } from "./types.js";

type Octokit = ReturnType<typeof getOctokit>;

export const REVIEW_MARKER = "<!-- codelens-reviewer -->";
const COMMENT_MARKER = "<!-- codelens-comment -->";

const SEVERITY_BADGE: Record<Severity, string> = {
  critical: "🔴 **Critical**",
  warning: "🟠 **Warning**",
  suggestion: "🔵 **Suggestion**",
  nit: "⚪ **Nit**",
};

export async function fetchChangedFiles(octokit: Octokit, pr: PullRequestInfo): Promise<ChangedFile[]> {
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner: pr.owner,
    repo: pr.repo,
    pull_number: pr.number,
    per_page: 100,
  });
  return files.map((f) => ({
    path: f.filename,
    previousPath: f.previous_filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch,
    commentable: parseCommentableLines(f.patch),
  }));
}

/** Find the inline comments earlier runs left on this PR, so a new push doesn't repeat them. */
export async function fetchPreviousComments(octokit: Octokit, pr: PullRequestInfo): Promise<PreviousComment[]> {
  const comments = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
    owner: pr.owner,
    repo: pr.repo,
    pull_number: pr.number,
    per_page: 100,
  });
  return comments
    // Anyone can paste the marker into a comment, so also require a bot author.
    .filter((c) => c.user?.type === "Bot" && c.body.startsWith(COMMENT_MARKER))
    .map((c) => ({
      path: c.path,
      line: c.line ?? undefined,
      title: c.body.slice(COMMENT_MARKER.length).trim().split("\n")[0] ?? "",
    }));
}

export function formatComment(c: ReviewComment): string {
  let body = `${SEVERITY_BADGE[c.severity]}: ${c.title}\n\n${c.body.trim()}`;
  if (c.suggestion !== undefined) {
    // The fence must be longer than any backtick run inside the suggested code.
    const longest = Math.max(0, ...(c.suggestion.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    body += `\n\n${fence}suggestion\n${c.suggestion.replace(/\n$/, "")}\n${fence}`;
  }
  return body;
}

export type ReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";

/** Pull the verdict line out of the model's summary; default to COMMENT. */
export function parseVerdict(summary: string): ReviewEvent {
  const section = /###\s*Verdict\s*\n+\s*\**\s*(APPROVE|COMMENT|REQUEST_CHANGES)/i.exec(summary);
  return (section?.[1]?.toUpperCase() as ReviewEvent | undefined) ?? "COMMENT";
}

/** The model's verdict, except that a review with a critical finding never approves. */
export function chooseEvent(verdict: ReviewEvent, comments: ReviewComment[]): ReviewEvent {
  return comments.some((c) => c.severity === "critical") ? "REQUEST_CHANGES" : verdict;
}

export async function postReview(
  octokit: Octokit,
  pr: PullRequestInfo,
  summary: string,
  comments: ReviewComment[],
  event: ReviewEvent,
  footer: string,
): Promise<{ url?: string; inlinePosted: number }> {
  const body = `${REVIEW_MARKER}\n## 🔎 CodeLens Review\n\n${summary.trim()}\n\n${footer}`;
  const inline = comments.map((c) => ({
    path: c.path,
    line: c.line,
    side: c.side,
    ...(c.startLine !== undefined ? { start_line: c.startLine, start_side: c.side } : {}),
    body: `${COMMENT_MARKER}\n${formatComment(c)}`,
  }));
  const bodyWithFindings =
    `${body}\n\n<details open><summary>Inline findings (${comments.length})</summary>\n\n` +
    comments.map((c) => `**\`${c.path}:${c.line}\`**: ${formatComment(c)}`).join("\n\n---\n\n") +
    `\n</details>`;

  // GitHub answers 422 (or 403) when the token may not APPROVE / REQUEST_CHANGES, or when it
  // rejects a line anchor. Give up the verdict first, then the inline anchors, never the findings.
  const attempts: { event: ReviewEvent; body: string; comments: typeof inline }[] = [{ event, body, comments: inline }];
  if (event !== "COMMENT") attempts.push({ event: "COMMENT", body, comments: inline });
  if (inline.length > 0) attempts.push({ event: "COMMENT", body: bodyWithFindings, comments: [] });

  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      const { data } = await octokit.rest.pulls.createReview({
        owner: pr.owner,
        repo: pr.repo,
        pull_number: pr.number,
        commit_id: pr.headSha,
        ...attempt,
      });
      return { url: data.html_url, inlinePosted: attempt.comments.length };
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      if (status !== 422 && status !== 403) throw err;
      lastError = err;
    }
  }
  throw lastError;
}
