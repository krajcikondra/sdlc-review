# sdlc-review

AI code review for Claude Code that you can extend with your own reviewers.

- **Built-in reviewers**: `solid` (design principles), `architecture` (fit with the project's
  structure, the right fix), `security` (injection, access control, XSS, secrets...) and
  `requirements` (the change against the task, when you give one).
- **Your reviewers** sit next to them in `.sdlc/review.json`, in the same shape: any agent in your
  project (`.claude/agents/`), for example one that runs your company's internal review tool.
- **A lead agent** runs all reviewers in parallel, has **every finding verified** against the code
  (refuted, duplicates merged, superseded ones marked) and writes **one report**.
- The developer's working copy is never touched: everything is read from git.

Part of [krajcik-sdlc](https://github.com/krajcikondra/sdlc), a family of Claude Code plugins for the
whole software development life cycle.

## Install

```
/plugin marketplace add krajcikondra/sdlc
/plugin install review@krajcik-sdlc
```

Needs Node.js 20+ and git. No other dependencies.

## Use

```
/review:run                         # current branch against the default branch
/review:run develop                 # against another base branch
/review:run 123                     # pull / merge request 123 (GitHub, GitLab)
/review:run https://github.com/acme/app/pull/123
/review:run --task "Customers can export their orders as CSV"     # also check against the task
/review:run --task docs/tasks/ORD-12.md --only security,requirements
```

The result is `.sdlc/review/runs/<date>-<branch>/review.md` (and `review.json` for tools); the chat
gets a summary with the errors. Nothing is posted to the pull request.

## How a run works

1. **`review-prepare`** resolves what to review, lists the changed files (lock files, baselines, build
   output and binaries are skipped), picks the reviewers whose `paths` match, splits large changes
   into batches and writes the run folder: `context.json` and `BRIEF.md`.
2. **`review:lead`** starts every reviewer in parallel with the same prompt: "read `BRIEF.md`, your
   files are in `context.json`, write your findings to `findings/<name>.json`". A reviewer without
   valid output is started once more, then reported as failed.
3. **`review:verifier`** tries to refute each finding against the code at head, groups duplicates
   and marks findings another fix makes obsolete. Nothing is deleted: an unproven or superseded
   finding goes down to `info` with the reason.
4. **`review-report`** merges it all into `review.md`, sorted by severity.

No workflow engine is needed: it runs in any Claude Code installation. `review:lead` is a normal
agent, so other skills, agents or your own workflows can start it with a prepared run folder.

## Configuration: `.sdlc/review.json`

Optional. Without it, the four built-in reviewers run on every changed file (`requirements` only
with `--task`).

```json
{
  "reviewers": {
    "solid":        { "agent": "review:solid",        "paths": ["src/**"] },
    "architecture": { "agent": "review:architecture", "paths": ["src/**", "app/**"] },
    "security":     { "agent": "review:security",     "paths": ["**"] },
    "requirements": { "agent": "review:requirements", "paths": ["**"], "needs": "task" },
    "coreview":     { "agent": "coreview-reviewer",   "paths": ["src/**", "app/**"], "model": "sonnet" }
  },
  "rules": ["docs/architecture.md"],
  "severity": "warning",
  "language": "en",
  "batch_size": 40
}
```

| Reviewer field | |
|---|---|
| `agent` | required: a plugin agent (`review:solid`) or an agent of the project / user (`.claude/agents/<name>.md`, matched by file name or frontmatter `name`) |
| `paths` | required: globs of changed files it reviews (`src/**`, `*.php`, `**`) |
| `model` | optional: overrides the agent's model |
| `needs` | optional: `"task"` = runs only with `--task` |
| `enabled` | optional: `false` turns it off without deleting it |

| Top-level field | |
|---|---|
| `rules` | extra rule files the reviewers read first (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `ARCHITECTURE.md`, `docs/architecture.md` are found automatically) |
| `severity` | lowest severity shown in `review.md` (`error`, `warning`, `info`); all findings are in `review.json` |
| `language` | language of the findings' text |
| `batch_size` | files per reviewer batch (default 40) |

`review-prepare` checks the config before anything runs and lists every problem.

## Your own reviewer

`/review:add-reviewer` writes the agent and the config entry for you. A reviewer only has to follow
the contract in the run's `BRIEF.md`:

- **input**: the run folder; its `context.json` has the base, head, merge base, all changed files
  and, under `reviewers`, this reviewer's files and output file;
- **reading code**: from git only (`git diff <merge-base> <head> -- <file>`, `git show <head>:<file>`);
  a tool that needs files on disk gets a separate `git worktree` of the head commit;
- **output**: a JSON array in `findings/<name>.json`:

```json
[{ "rule": "sql-injection", "severity": "error", "file": "src/OrderRepository.php", "line": 42,
   "title": "Order filter is concatenated into SQL", "detail": "...", "suggestion": "..." }]
```

A reviewer that wraps another tool (an internal reviewer, a linter, a scanner) runs it on the head
commit and maps its findings to these fields.

**Nesting limit**: Claude Code lets subagents start subagents three levels below the main
conversation. A run uses main → `review:lead` → reviewer, so a reviewer may start agents of its own
(one more level) when `/review:run` is started from the main conversation.

## Scripts

`review-prepare` and `review-report` are on the PATH of Claude's shell while the plugin is enabled
(the plugin's `bin/` folder):

```
review-prepare [<base> | <PR number> | <PR url>] [--head <ref>] [--base <ref>] [--task <file|text>] [--only a,b] [--json]
review-report collect <run>     # validate reviewer outputs, number findings → findings.json
review-report final <run>       # apply verdicts.json → review.json, review.md
```

Run folders are in `.sdlc/review/runs/`, ignored by git through `.sdlc/review/.gitignore`.

## Development

```
npm test        # node --test: temporary git repositories with a bare origin, PR refs, reports
```

## License

MIT
