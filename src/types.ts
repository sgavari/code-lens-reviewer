import type { CommentableLines, Side } from "./diff.js";

export type Severity = "critical" | "warning" | "suggestion" | "nit";

export interface ChangedFile {
  path: string;
  previousPath?: string;
  status: string; // added | modified | removed | renamed | ...
  additions: number;
  deletions: number;
  patch?: string;
  commentable: CommentableLines;
}

export interface ReviewComment {
  path: string;
  line: number;
  side: Side;
  startLine?: number;
  severity: Severity;
  title: string;
  body: string;
  suggestion?: string;
}

/** An inline comment CodeLens left on an earlier run for the same PR. */
export interface PreviousComment {
  path: string;
  /** Undefined when the line is no longer part of the diff. */
  line?: number;
  title: string;
}

export interface PullRequestInfo {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  author: string;
}
