import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { minimatch } from "minimatch";
import { z } from "zod";
import { annotatePatch, nearestCommentable } from "./diff.js";
import type { ChangedFile, ReviewComment } from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_READ_LINES = 400;
const MAX_SEARCH_MATCHES = 80;
const MAX_LIST_FILES = 400;
const MAX_LINE_CHARS = 400;

export interface ToolContext {
  /** Absolute path of the checked-out repository (GITHUB_WORKSPACE). */
  workspace: string;
  files: Map<string, ChangedFile>;
  comments: ReviewComment[];
  maxComments: number;
  log?: (msg: string) => void;
}

/**
 * Resolve a repo-relative path and refuse anything that escapes the workspace
 * (including via symlinks) or reaches into .git. The PR under review is untrusted
 * input, so a prompt-injected "read ../../.env" must fail.
 */
export async function resolveInWorkspace(workspace: string, relPath: string): Promise<string> {
  const root = await fs.realpath(workspace);
  const candidate = path.resolve(root, relPath);
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw new Error(`File not found: ${relPath}`);
  }
  const rel = path.relative(root, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path is outside the repository: ${relPath}`);
  }
  if (rel === ".git" || rel.startsWith(`.git${path.sep}`)) {
    throw new Error("Reading inside .git is not allowed");
  }
  return real;
}

function clip(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} …[line clipped]` : line;
}

export function createTools(ctx: ToolContext) {
  const log = ctx.log ?? (() => {});

  const getFileDiff = betaZodTool({
    name: "get_file_diff",
    description:
      "Get the diff for one file changed in this pull request, annotated with line numbers. " +
      "Lines prefixed R<n> are line n of the NEW file (added or unchanged context), " +
      "L<n> are line n of the OLD file (deleted). Use these numbers for add_review_comment.",
    inputSchema: z.object({
      path: z.string().describe("Path of a changed file, exactly as listed in the changed-files list"),
    }),
    run: async ({ path: p }) => {
      log(`get_file_diff ${p}`);
      const file = ctx.files.get(p);
      if (!file) throw new Error(`${p} is not changed in this PR. Changed files: ${[...ctx.files.keys()].join(", ")}`);
      const header =
        `File: ${file.path} (${file.status}, +${file.additions}/-${file.deletions})` +
        (file.previousPath ? `\nRenamed from: ${file.previousPath}` : "");
      return `${header}\n\n${annotatePatch(file.patch)}`;
    },
  });

  const readFile = betaZodTool({
    name: "read_file",
    description:
      "Read a file from the repository at the PR's head commit, with line numbers. Use it to see " +
      "full context around a change: callers, type definitions, config, tests. Reads at most " +
      `${MAX_READ_LINES} lines per call; page through longer files with start_line.`,
    inputSchema: z.object({
      path: z.string().describe("Repository-relative path, e.g. src/api/users.ts"),
      start_line: z.number().int().min(1).optional().describe("First line to read (1-based). Default 1."),
      end_line: z.number().int().min(1).optional().describe("Last line to read, inclusive."),
    }),
    run: async ({ path: p, start_line, end_line }) => {
      log(`read_file ${p} ${start_line ?? 1}-${end_line ?? ""}`);
      const abs = await resolveInWorkspace(ctx.workspace, p);
      const stat = await fs.stat(abs);
      if (stat.isDirectory()) throw new Error(`${p} is a directory; use list_files instead`);
      if (stat.size > 2_000_000) throw new Error(`${p} is ${stat.size} bytes, too large to read; use search_repo`);
      const buf = await fs.readFile(abs);
      if (buf.subarray(0, 8000).includes(0)) throw new Error(`${p} looks like a binary file`);

      const lines = buf.toString("utf8").split("\n");
      const total = lines.length;
      const start = Math.min(start_line ?? 1, total);
      const end = Math.min(end_line ?? start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, total);
      const width = String(end).length;
      const body = lines
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(width)} | ${clip(l)}`)
        .join("\n");
      const more = end < total ? `\n[showing lines ${start}-${end} of ${total}; call again with start_line=${end + 1} for more]` : "";
      return `File: ${p} (${total} lines)\n${body}${more}`;
    },
  });

  const searchRepo = betaZodTool({
    name: "search_repo",
    description:
      "Search the repository's tracked files with git grep. Use it to find callers of a changed " +
      "function, other implementations of a pattern, where a type or config key is used, or whether " +
      "a helper already exists. Returns path:line: text matches.",
    inputSchema: z.object({
      pattern: z.string().min(1).describe("Search pattern (extended regex unless fixed_string is true)"),
      fixed_string: z.boolean().optional().describe("Treat pattern as a literal string. Default false."),
      ignore_case: z.boolean().optional().describe("Case-insensitive match. Default false."),
      path_glob: z.string().optional().describe("Limit to files matching this git pathspec glob, e.g. 'src/**/*.ts'"),
    }),
    run: async ({ pattern, fixed_string, ignore_case, path_glob }) => {
      log(`search_repo ${JSON.stringify(pattern)} ${path_glob ?? ""}`);
      const args = ["grep", "-n", "-I", "--no-color", fixed_string ? "-F" : "-E"];
      if (ignore_case) args.push("-i");
      args.push("-e", pattern, "--");
      if (path_glob) args.push(`:(glob)${path_glob}`);
      let stdout = "";
      try {
        ({ stdout } = await execFileAsync("git", args, { cwd: ctx.workspace, maxBuffer: 32 * 1024 * 1024 }));
      } catch (err: unknown) {
        const e = err as { code?: number; stderr?: string };
        if (e.code === 1) return "No matches.";
        throw new Error(`git grep failed: ${e.stderr?.trim() || String(err)}`);
      }
      const matches = stdout.split("\n").filter(Boolean);
      const shown = matches.slice(0, MAX_SEARCH_MATCHES).map(clip).join("\n");
      const more =
        matches.length > MAX_SEARCH_MATCHES
          ? `\n[${matches.length - MAX_SEARCH_MATCHES} more matches not shown; narrow the pattern or path_glob]`
          : "";
      return `${matches.length} match(es):\n${shown}${more}`;
    },
  });

  const listFiles = betaZodTool({
    name: "list_files",
    description:
      "List tracked files in the repository, optionally filtered by a glob. Use it to learn the " +
      "project layout, or to find tests, configs and sibling modules.",
    inputSchema: z.object({
      glob: z.string().optional().describe("Glob filter, e.g. 'src/**/*.ts' or '**/*.test.*'. Default: all files."),
    }),
    run: async ({ glob }) => {
      log(`list_files ${glob ?? "*"}`);
      const { stdout } = await execFileAsync("git", ["ls-files"], { cwd: ctx.workspace, maxBuffer: 32 * 1024 * 1024 });
      let files = stdout.split("\n").filter(Boolean);
      if (glob) files = files.filter((f) => minimatch(f, glob, { dot: true, matchBase: !glob.includes("/") }));
      const shown = files.slice(0, MAX_LIST_FILES).join("\n");
      const more =
        files.length > MAX_LIST_FILES ? `\n[${files.length - MAX_LIST_FILES} more files not shown; use a narrower glob]` : "";
      return files.length ? `${files.length} file(s):\n${shown}${more}` : "No files match.";
    },
  });

  const addReviewComment = betaZodTool({
    name: "add_review_comment",
    description:
      "Record an inline review comment on a specific line of the diff. Only comment on real, " +
      "specific problems you have verified (bugs, missing null/error handling, security issues, " +
      "unpaginated queries, race conditions, broken contracts, missing tests for risky logic). " +
      "The line must appear in the file's diff: use an R<n> number with side RIGHT, or an L<n> " +
      "number with side LEFT. Comments are posted together when the review is submitted.",
    inputSchema: z.object({
      path: z.string().describe("Changed file path"),
      line: z.number().int().min(1).describe("Line number from get_file_diff (the number after R or L)"),
      side: z.enum(["RIGHT", "LEFT"]).optional().describe("RIGHT for R<n> lines (default), LEFT for deleted L<n> lines"),
      start_line: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("For a multi-line comment, the first line of the range (same side, must be < line)"),
      severity: z.enum(["critical", "warning", "suggestion", "nit"]),
      title: z.string().min(3).max(120).describe("One-line summary, e.g. 'Missing null check on user lookup'"),
      body: z.string().min(10).describe("What is wrong, why it matters, and how to fix it. Markdown allowed."),
      suggestion: z
        .string()
        .optional()
        .describe(
          "Optional replacement code for exactly the commented line range (RIGHT side only). " +
            "Rendered as a one-click GitHub suggestion, so it must be complete, correctly indented code.",
        ),
    }),
    run: async (input) => {
      const side = input.side ?? "RIGHT";
      log(`add_review_comment ${input.path}:${input.line} [${input.severity}] ${input.title}`);

      if (ctx.comments.length >= ctx.maxComments) {
        throw new Error(
          `Comment limit (${ctx.maxComments}) reached. Stop adding comments and write the final summary, ` +
            "mentioning any remaining lower-priority issues there.",
        );
      }
      const file = ctx.files.get(input.path);
      if (!file) throw new Error(`${input.path} is not changed in this PR; only changed files can get inline comments`);

      const valid = file.commentable[side];
      for (const ln of [input.line, input.start_line].filter((n): n is number => n !== undefined)) {
        if (!valid.has(ln)) {
          const near = nearestCommentable(valid, ln);
          throw new Error(
            `Line ${ln} (${side}) is not part of the diff for ${input.path}, so GitHub would reject it. ` +
              (near.length ? `Nearest commentable ${side} lines: ${near.join(", ")}.` : `No ${side} lines in this diff.`),
          );
        }
      }
      if (input.start_line !== undefined && input.start_line >= input.line) {
        throw new Error("start_line must be less than line");
      }
      if (input.start_line !== undefined) {
        for (let ln = input.start_line; ln < input.line; ln++) {
          if (!valid.has(ln)) {
            throw new Error(
              `Lines ${input.start_line}-${input.line} span more than one diff hunk, which GitHub rejects. ` +
                "Use a range inside a single hunk, or a single line.",
            );
          }
        }
      }
      if (input.suggestion !== undefined && side !== "RIGHT") {
        throw new Error("suggestions can only replace RIGHT-side (new) lines");
      }
      if (ctx.comments.some((c) => c.path === input.path && c.line === input.line && c.side === side)) {
        throw new Error(`There is already a comment on ${input.path}:${input.line}; fold this point into it or skip it`);
      }

      ctx.comments.push({
        path: input.path,
        line: input.line,
        side,
        startLine: input.start_line,
        severity: input.severity,
        title: input.title,
        body: input.body,
        suggestion: input.suggestion,
      });
      return `Recorded comment ${ctx.comments.length}/${ctx.maxComments} on ${input.path}:${input.line}.`;
    },
  });

  return [getFileDiff, readFile, searchRepo, listFiles, addReviewComment];
}
