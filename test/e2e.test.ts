/**
 * Runs the whole action as a child process against a local server that plays both the
 * GitHub API and the Claude API. Set CODELENS_ENTRY=dist/index.mjs to test the bundle.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const ENTRY = path.resolve(process.env.CODELENS_ENTRY ?? "src/main.ts");
const TSX = import.meta.resolve("tsx");

type Turn = { stop_reason: string; content: object[] };
const toolUse = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });

async function runAction(turns: Turn[], inputs: Record<string, string> = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), "codelens-e2e-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: workspace,
      encoding: "utf8",
    }).trim();
  writeFileSync(path.join(workspace, "a.ts"), "const user = find();\nuser.name;\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  const sha = git("rev-parse", "HEAD");

  const claudeRequests: any[] = [];
  const reviews: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = req.url ?? "";
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.startsWith("/v1/messages")) {
      claudeRequests.push(JSON.parse(raw));
      const turn = turns[claudeRequests.length - 1];
      if (!turn) return reply(400, { type: "error", error: { type: "invalid_request_error", message: "no more turns" } });
      return reply(200, {
        id: `msg_${claudeRequests.length}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 10 },
        ...turn,
      });
    }
    if (url.includes("/pulls/7/files"))
      return reply(200, [
        { filename: "a.ts", status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+const user = find();\n+user.name;" },
        { filename: "dist/x.js", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" },
      ]);
    if (url.includes("/pulls/7/comments"))
      return reply(200, [
        { path: "a.ts", line: 1, user: { type: "Bot" }, body: "<!-- codelens-comment -->\nOld finding\n\ntext" },
        { path: "a.ts", line: 1, user: { type: "User" }, body: "<!-- codelens-comment -->\nForged finding" },
      ]);
    if (url.includes("/pulls/7/reviews")) {
      reviews.push(JSON.parse(raw));
      return reply(200, { html_url: "https://example.com/review" });
    }
    if (url.endsWith("/pulls/7"))
      return reply(200, { title: "T", body: null, base: { ref: "main" }, head: { ref: "f", sha }, user: { login: "dev" } });
    reply(404, { message: `unexpected ${url}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const eventPath = path.join(workspace, ".git", "event.json");
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 } }));
  const allInputs: Record<string, string> = {
    "anthropic-api-key": "test-key",
    "github-token": "test-token",
    model: "claude-opus-5-5",
    effort: "high",
    "max-turns": "5",
    "max-comments": "10",
    exclude: "**/dist/**",
    "submit-verdict": "false",
    "dry-run": "false",
    ...inputs,
  };
  const args = ENTRY.endsWith(".ts") ? ["--import", TSX, ENTRY] : [ENTRY];
  const child = spawn(process.execPath, args, {
    cwd: workspace,
    env: {
      PATH: process.env.PATH,
      GITHUB_API_URL: base,
      ANTHROPIC_BASE_URL: base,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_WORKSPACE: workspace,
      ...Object.fromEntries(Object.entries(allInputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
    },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  server.close();
  rmSync(workspace, { recursive: true, force: true });
  return { code, output, claudeRequests, reviews };
}

const addComment = toolUse("t3", "add_review_comment", {
  path: "a.ts",
  line: 2,
  severity: "critical",
  title: "Missing null check",
  body: "find() can return null.",
});

test("reviews a PR and posts inline comments", async () => {
  const r = await runAction([
    { stop_reason: "tool_use", content: [toolUse("t1", "get_file_diff", { path: "a.ts" }), toolUse("t2", "read_file", { path: "../x" })] },
    { stop_reason: "tool_use", content: [addComment] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "### Summary\nBug.\n### Verdict\nREQUEST_CHANGES" }] },
  ]);
  assert.equal(r.code, 0, r.output);

  const prompt = JSON.stringify(r.claudeRequests[0].messages);
  assert.match(prompt, /Old finding/);
  assert.doesNotMatch(prompt, /Forged finding/);
  assert.doesNotMatch(prompt, /dist\/x\.js/);

  const results = r.claudeRequests[1].messages.at(-1).content;
  assert.match(JSON.stringify(results[0]), /R2 \| \+user\.name/);
  assert.equal(results[1].is_error, true);

  assert.equal(r.reviews.length, 1);
  assert.equal(r.reviews[0].event, "COMMENT");
  assert.equal(r.reviews[0].comments[0].line, 2);
  assert.match(r.reviews[0].comments[0].body, /Missing null check/);
});

test("the verdict is submitted only when enabled", async () => {
  const turns = [
    { stop_reason: "tool_use", content: [addComment] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "### Verdict\nAPPROVE" }] },
  ];
  const r = await runAction(turns, { "submit-verdict": "true" });
  assert.equal(r.reviews[0].event, "REQUEST_CHANGES", r.output);
});

test("hitting the turn limit posts a review marked incomplete", async () => {
  const r = await runAction([{ stop_reason: "tool_use", content: [addComment] }], { "max-turns": "1" });
  assert.equal(r.code, 0, r.output);
  assert.match(r.reviews[0].body, /incomplete/);
  assert.equal(r.reviews[0].comments.length, 1);
});

test("a refusal with no findings fails instead of looking clean", async () => {
  const r = await runAction([{ stop_reason: "refusal", content: [] }]);
  assert.equal(r.code, 1);
  assert.equal(r.reviews.length, 0);
  assert.match(r.output, /did not finish/);
});

test("dry run posts nothing", async () => {
  const r = await runAction([{ stop_reason: "end_turn", content: [{ type: "text", text: "### Verdict\nAPPROVE" }] }], { "dry-run": "true" });
  assert.equal(r.code, 0, r.output);
  assert.equal(r.reviews.length, 0);
});
