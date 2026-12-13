import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseEvent, formatComment, parseVerdict, postReview } from "../src/github.js";
import type { PullRequestInfo, ReviewComment } from "../src/types.js";

const pr = { owner: "o", repo: "r", number: 1, headSha: "abc" } as PullRequestInfo;
const comment: ReviewComment = { path: "a.ts", line: 3, side: "RIGHT", severity: "critical", title: "Bug", body: "Broken." };

/** Fake Octokit whose createReview fails with the given statuses, then succeeds. */
function fakeOctokit(...failures: number[]) {
  const calls: { event: string; body: string; comments: unknown[] }[] = [];
  const createReview = async (args: (typeof calls)[number]) => {
    calls.push(args);
    const status = failures.shift();
    if (status) throw Object.assign(new Error("rejected"), { status });
    return { data: { html_url: "url" } };
  };
  return { calls, octokit: { rest: { pulls: { createReview } } } as unknown as Parameters<typeof postReview>[0] };
}

test("parses the verdict and defaults to COMMENT", () => {
  assert.equal(parseVerdict("### Verdict\n**REQUEST_CHANGES**"), "REQUEST_CHANGES");
  assert.equal(parseVerdict("### Verdict\nAPPROVE"), "APPROVE");
  assert.equal(parseVerdict("I would APPROVE this"), "COMMENT");
});

test("never approves with a critical finding", () => {
  assert.equal(chooseEvent("APPROVE", [comment]), "REQUEST_CHANGES");
  assert.equal(chooseEvent("APPROVE", []), "APPROVE");
});

test("suggestion fences survive backticks in the code", () => {
  assert.match(formatComment({ ...comment, suggestion: "```js\nx\n```" }), /\n````suggestion\n```js\nx\n```\n````$/);
});

test("a refused verdict keeps the inline comments", async () => {
  const { octokit, calls } = fakeOctokit(422);
  const result = await postReview(octokit, pr, "s", [comment], "APPROVE", "f");
  assert.equal(result.inlinePosted, 1);
  assert.deepEqual(calls.map((c) => c.event), ["APPROVE", "COMMENT"]);
});

test("refused anchors move the findings into the body", async () => {
  const { octokit, calls } = fakeOctokit(422);
  const result = await postReview(octokit, pr, "s", [comment], "COMMENT", "f");
  assert.equal(result.inlinePosted, 0);
  assert.match(calls[1]?.body ?? "", /a\.ts:3.*Bug/s);
});

test("other errors are not swallowed", async () => {
  const { octokit, calls } = fakeOctokit(500);
  await assert.rejects(postReview(octokit, pr, "s", [comment], "APPROVE", "f"), /rejected/);
  assert.equal(calls.length, 1);
});
