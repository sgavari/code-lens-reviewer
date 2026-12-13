import assert from "node:assert/strict";
import { test } from "node:test";
import { annotatePatch, nearestCommentable, parseCommentableLines } from "../src/diff.js";

const PATCH = [
  "@@ -10,3 +10,4 @@ function foo()",
  " const a = 1;",
  "-const b = 2;",
  "+const b = maybeNull();",
  "+const c = 3;",
  " return a + b;",
  "@@ -40,1 +41,2 @@",
  " end();",
  "+more();",
  "\\ No newline at end of file",
].join("\n");

test("collects commentable lines per side across hunks", () => {
  const lines = parseCommentableLines(PATCH);
  assert.deepEqual([...lines.RIGHT], [10, 11, 12, 13, 41, 42]);
  assert.deepEqual([...lines.LEFT], [11]);
});

test("a missing patch has no commentable lines", () => {
  assert.equal(parseCommentableLines(undefined).RIGHT.size, 0);
  assert.match(annotatePatch(undefined), /no textual diff/);
});

test("annotated numbers match the commentable lines", () => {
  const out = annotatePatch(PATCH);
  assert.match(out, /R11 \| \+const b = maybeNull\(\);/);
  assert.match(out, /L11 \| -const b = 2;/);
  assert.match(out, /R42 \| \+more\(\);/);
});

test("suggests the nearest valid lines", () => {
  assert.deepEqual(nearestCommentable(new Set([1, 10, 11, 50]), 12, 2), [10, 11]);
});
