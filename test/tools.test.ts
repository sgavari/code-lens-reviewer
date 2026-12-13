import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { parseCommentableLines } from "../src/diff.js";
import { createTools, resolveInWorkspace, type ToolContext } from "../src/tools.js";

let dir: string;
let repo: string;
let ctx: ToolContext;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "codelens-"));
  repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(dir, "secret.txt"), "hunter2");
  writeFileSync(path.join(repo, "src/a.ts"), "const user = find();\nuser.name;\n");
  symlinkSync(path.join(dir, "secret.txt"), path.join(repo, "link.txt"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
});
after(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  const patch = "@@ -0,0 +1,2 @@\n+const user = find();\n+user.name;\n@@ -8,1 +10,1 @@\n+x";
  ctx = {
    workspace: repo,
    files: new Map([
      ["src/a.ts", { path: "src/a.ts", status: "added", additions: 3, deletions: 0, patch, commentable: parseCommentableLines(patch) }],
    ]),
    comments: [],
    maxComments: 2,
  };
});

async function call(name: string, input: unknown): Promise<string> {
  const tool = createTools(ctx).find((t) => t.name === name);
  assert.ok(tool);
  return String(await tool.run(tool.parse(input) as never));
}
const comment = (extra: object) => ({
  path: "src/a.ts",
  line: 2,
  severity: "warning",
  title: "Missing null check",
  body: "find() can return null here.",
  ...extra,
});

test("paths cannot leave the workspace or enter .git", async () => {
  await assert.rejects(resolveInWorkspace(repo, "../secret.txt"), /outside the repository/);
  await assert.rejects(resolveInWorkspace(repo, path.join(dir, "secret.txt")), /outside the repository/);
  await assert.rejects(resolveInWorkspace(repo, "link.txt"), /outside the repository/);
  await assert.rejects(resolveInWorkspace(repo, ".git/config"), /not allowed/);
});

test("reads, searches and lists files", async () => {
  assert.match(await call("read_file", { path: "src/a.ts" }), /2 \| user\.name;/);
  assert.match(await call("search_repo", { pattern: "find\\(" }), /src\/a\.ts:1:/);
  assert.equal(await call("search_repo", { pattern: "nothing_here" }), "No matches.");
  assert.match(await call("list_files", { glob: "src/**/*.ts" }), /^1 file/);
});

test("a search pattern cannot be read as a git option", async () => {
  assert.equal(await call("search_repo", { pattern: "--open-files-in-pager=touch pwned" }), "No matches.");
});

test("records a valid comment", async () => {
  await call("add_review_comment", comment({ start_line: 1 }));
  assert.equal(ctx.comments.length, 1);
  assert.equal(ctx.comments[0]?.side, "RIGHT");
});

test("rejects comments GitHub would refuse", async () => {
  await assert.rejects(call("add_review_comment", comment({ line: 5 })), /Nearest commentable/);
  await assert.rejects(call("add_review_comment", comment({ path: "b.ts" })), /not changed/);
  await assert.rejects(call("add_review_comment", comment({ start_line: 1, line: 10 })), /more than one diff hunk/);
  assert.equal(ctx.comments.length, 0);
});

test("rejects duplicates and enforces the comment limit", async () => {
  await call("add_review_comment", comment({}));
  await assert.rejects(call("add_review_comment", comment({})), /already a comment/);
  await call("add_review_comment", comment({ line: 1 }));
  await assert.rejects(call("add_review_comment", comment({ line: 10 })), /limit/);
});
