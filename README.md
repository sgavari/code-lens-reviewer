# CodeLens Reviewer

A GitHub Action that reviews pull requests with Claude. When a PR opens, an agent reads the diff, looks up whatever context it needs in the repository, and posts inline comments on the lines that have problems.

It is an agent rather than a single prompt: Claude decides which files to open and what to search for, so it can check how a changed function is called before commenting on it.

## Set it up

1. Add your Anthropic API key as a repository secret named `ANTHROPIC_API_KEY`.
2. Add `.github/workflows/review.yml`, replacing `OWNER` with the account that hosts this repository:

```yaml
name: CodeLens review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: ${{ !github.event.pull_request.draft && github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          persist-credentials: false
      - uses: OWNER/code-lens-reviewer@main
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

3. Open a pull request.

## How it works

```
pull_request event
  → fetch the PR, its changed files and earlier CodeLens comments
  → agent loop: Claude calls tools until it has seen enough
  → post one review with a summary and inline comments
```

| Tool | What it does |
| --- | --- |
| `get_file_diff` | Shows a file's diff with explicit line numbers |
| `read_file` | Reads any file in the checkout |
| `search_repo` | Runs `git grep`, for example to find callers |
| `list_files` | Lists tracked files by glob |
| `add_review_comment` | Records an inline comment |

Design choices:

- **Line numbers are checked before posting.** GitHub rejects a whole review if one comment targets a line outside the diff. `add_review_comment` validates each line and tells the agent the nearest valid ones, so it can correct itself.
- **Findings are not lost.** If GitHub still refuses the inline comments, they are posted in the review body.
- **Unfinished reviews say so.** If the agent hits its turn limit, the review is marked incomplete. If it has nothing to show, the job fails.
- **New pushes avoid repeats.** The agent is given its earlier comments and told not to post them again.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `anthropic-api-key` | required | Anthropic API key |
| `github-token` | `github.token` | Needs `pull-requests: write` |
| `model` | `claude-opus-5-5` | Claude model ID |
| `effort` | `high` | `low`, `medium`, `high`, `xhigh` or `max` |
| `max-turns` | `40` | Maximum model calls per review |
| `max-comments` | `15` | Maximum inline comments per review |
| `instructions` | none | Extra guidance, such as project conventions |
| `exclude` | lockfiles, `dist`, minified JS | Globs to skip, one per line |
| `submit-verdict` | `false` | Submit as approve or request changes, not a plain comment |
| `dry-run` | `false` | Print the review to the job log only |

Outputs: `verdict`, `comment-count`, `review-url`.

## Security

Code in a pull request is untrusted and may contain text aimed at the reviewer.

- The agent's tools cannot run code, write files or reach the network.
- File reads are confined to the checkout, including through symlinks, and `.git` is blocked.
- The prompt tells Claude to treat PR content as data. That lowers the risk of manipulation but does not remove it, so `submit-verdict` is off by default. Don't use this as your only required approval.
- Pull requests from forks are skipped, because GitHub does not give them secrets. Don't switch the workflow to `pull_request_target` to work around this without reviewing the risks.

The diff and any files the agent reads are sent to the Anthropic API.

## Development

Requires Node 20 or later.

```sh
npm ci
npm run typecheck
npm test
npm run build   # commit dist/ afterwards: GitHub runs the action from it
```

The end-to-end tests run the whole action against a local server that stands in for GitHub and Claude, so they need no API key.
