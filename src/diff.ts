/**
 * Unified-diff helpers.
 *
 * GitHub only accepts inline review comments on lines that appear in the PR diff:
 * added or context lines on the RIGHT (new file) side, deleted lines on the LEFT
 * (old file) side. We parse each file's patch so the agent can (a) see explicit
 * line numbers and (b) be told immediately when it targets a line GitHub would reject.
 */

export type Side = "LEFT" | "RIGHT";

export interface CommentableLines {
  RIGHT: Set<number>;
  LEFT: Set<number>;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/** Collect every line number GitHub will accept a review comment on, per side. */
export function parseCommentableLines(patch: string | undefined): CommentableLines {
  const result: CommentableLines = { RIGHT: new Set(), LEFT: new Set() };
  if (!patch) return result;

  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const raw of patch.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith("\\")) continue; // "\ No newline at end of file"

    const marker = raw[0];
    if (marker === "+") {
      result.RIGHT.add(newLine++);
    } else if (marker === "-") {
      result.LEFT.add(oldLine++);
    } else {
      // Context line (leading space, or an empty line from a trimmed trailing space).
      result.RIGHT.add(newLine++);
      oldLine++;
    }
  }
  return result;
}

/**
 * Render a patch with explicit line numbers so the model never has to count lines.
 *
 *   @@ -10,3 +10,4 @@ function foo()
 *     R10 |  const a = 1;
 *     R11 | +const b = maybeNull();
 *     L11 | -const b = 2;
 *     R12 |  return a + b;
 */
export function annotatePatch(patch: string | undefined): string {
  if (!patch) return "(no textual diff available: binary file, or too large for the GitHub API)";

  const out: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const raw of patch.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      out.push(raw);
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("\\")) {
      out.push(`       | ${raw}`);
      continue;
    }

    const marker = raw[0] ?? " ";
    const text = raw.slice(1);
    if (marker === "+") {
      out.push(`${`R${newLine++}`.padStart(6)} | +${text}`);
    } else if (marker === "-") {
      out.push(`${`L${oldLine++}`.padStart(6)} | -${text}`);
    } else {
      out.push(`${`R${newLine++}`.padStart(6)} |  ${text}`);
      oldLine++;
    }
  }
  return out.join("\n");
}

/** Return the nearest commentable lines to `line`, to help the model recover from a miss. */
export function nearestCommentable(lines: Set<number>, line: number, count = 5): number[] {
  return [...lines]
    .sort((a, b) => Math.abs(a - line) - Math.abs(b - line) || a - b)
    .slice(0, count)
    .sort((a, b) => a - b);
}
