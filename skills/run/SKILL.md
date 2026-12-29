---
name: run
description: Code review of the current branch or a pull request by several AI reviewers in parallel - built-in SOLID, architecture and security reviewers, a requirements reviewer when a task is given, plus the project's own reviewers from .sdlc/review.json - with every finding verified against the code and one merged report (review.md). Use when the user asks for a code review of a branch, a PR number or link, "review my changes", "zkontroluj PR", or runs /review:run.
argument-hint: "[base branch | PR number | PR url] [--task <file or text>] [--only name,name] [--severity error|warning|info]"
allowed-tools: Bash(review-prepare *), Bash(review-report *), Bash(git *), Read, Agent
---

# Code review run

You start the run and show the result. The review itself is done by the agent `review:lead`, which
starts the reviewers, has the findings verified and writes the report.

## 1. Prepare

From the project folder: `review-prepare <arguments as given>` (`review-prepare --help` lists them).
It resolves what to review (the current branch against the default branch, a base branch, or a PR),
picks the reviewers from `.sdlc/review.json` (without it: solid, architecture, security, and
requirements when `--task` is given) and prints the run folder `<run>`.

- "Nothing to review" → say it and stop.
- A config error lists every problem: show them and stop (the user fixes `.sdlc/review.json`, or
  `/review:add-reviewer` creates a missing agent).
- "target branch guessed" → mention it; the user may rerun with `--base`.
- Uncommitted changes are not reviewed: mention it when the output says so.

If `review-prepare` is not found, the plugin's `bin/` is not on PATH: use
`node ${CLAUDE_PLUGIN_ROOT}/bin/review-prepare` (and the same for `review-report`).

## 2. Review

Start the agent `review:lead` with the prompt `Run the code review in <run>.` and wait for it.

If it answers that it cannot start subagents (nesting limit, for example when this skill itself runs
inside an agent), do its steps yourself: read `${CLAUDE_PLUGIN_ROOT}/agents/lead.md` and follow it with
the same `<run>`.

## 3. Result

Reply with:
- what was reviewed: head → base (or PR #n), files and size, which reviewers ran and which were
  skipped or failed;
- the summary line and every error in one line (id, title, `file:line`);
- the absolute path to `<run>/review.md` (and `review.json` for tools).

Do not paste the whole report and do not add findings of your own. Nothing is posted anywhere: the
report stays in the run folder.
