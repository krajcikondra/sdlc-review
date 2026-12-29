---
name: add-reviewer
description: Adds the project's own reviewer to the code review - writes an agent in .claude/agents/ that follows the review contract (reads the run's BRIEF.md, writes findings JSON) and registers it in .sdlc/review.json next to the built-in reviewers, in the same shape (agent, paths). The reviewer can check project rules itself, or run an existing review tool (an internal reviewer, a linter, a scanner) and convert its output. Use when the user wants an extra or company-specific reviewer, "add our coreview to the review", "přidej vlastního reviewera", or runs /review:add-reviewer.
argument-hint: "[name] [what it should check or which tool it runs]"
allowed-tools: Read, Write, Edit, Glob, Grep, Bash(git *), Bash(review-prepare *), AskUserQuestion
---

# Add a project reviewer

Every reviewer, built-in or the project's own, gets the same input (the run folder with `context.json`
and `BRIEF.md`) and writes the same output (a JSON array of findings). A project reviewer is therefore
just an agent file plus an entry in `.sdlc/review.json`.

## 1. What it does

From the arguments, else one AskUserQuestion:
- **name**: lower case, e.g. `coreview`, `domain-rules`, `api-contract`;
- **kind**:
  - *rules* - the agent itself reviews against rules you describe or a rules file in the repository;
  - *tool* - the agent runs an existing review tool or skill on the head commit and converts its
    findings (ask for the command or skill and where it writes its result);
- **paths**: which changed files it reviews (globs, e.g. `["src/**", "app/**"]`; `["**"]` for all);
- **model**: optional (`sonnet` is enough for running a tool, `opus` for judging code).

## 2. Write the agent

`.claude/agents/<name>-reviewer.md` (shared with the team when committed):

```markdown
---
name: <name>-reviewer
description: <one sentence: what it checks>. Project reviewer for the review plugin: started by review:lead with a run folder.
tools: Bash, Read, Grep, Glob, Write
disallowedTools: Edit, NotebookEdit
---

# Reviewer: <name>

Read the run's `BRIEF.md` first and follow it: what changed, how to read it from git without
touching the working copy, what to report, and the output format. Your files and output file are in
the run's `context.json` under your reviewer name.

<rules kind: what to check, with the project's own terms, what is an error / warning / info, and
 the `rule` ids to use; or point to the rules file in the repository>

<tool kind: how to run the tool on the head commit (from the brief) - never on the developer's
 working copy: if the tool needs files on disk, create a separate worktree
 `git -C <repo> worktree add --detach <tmp folder> <head sha>` and remove it afterwards
 (`git worktree remove --force <tmp folder>`); where the tool writes its result; how its fields map
 to the findings format (rule, severity, file, line, title, detail, suggestion); keep only findings in
 your files; drop nothing else on the way>
```

If the tool or skill itself starts subagents, note it in the agent: the review runs it three levels
deep (main conversation → review:lead → this reviewer → the tool's agents), which is the limit; it
works when `/review:run` is started from the main conversation.

## 3. Register it

Add the entry to `.sdlc/review.json`. If the file does not exist, create it with the built-in
reviewers first, so they keep running:

```json
{
  "reviewers": {
    "solid":        { "agent": "review:solid",        "paths": ["**"] },
    "architecture": { "agent": "review:architecture", "paths": ["**"] },
    "security":     { "agent": "review:security",     "paths": ["**"] },
    "requirements": { "agent": "review:requirements", "paths": ["**"], "needs": "task" },
    "<name>":       { "agent": "<name>-reviewer",     "paths": ["src/**"] }
  }
}
```

Add `"model"` only when the user chose one.

## 4. Check

`review-prepare --only <name>` on a branch with changes must list the reviewer (or say no changed file
matches its paths). A config error names the problem: fix it. Then tell the user: the files to commit
(`.claude/agents/<name>-reviewer.md`, `.sdlc/review.json`), and that `/review:run` now runs it with the
others. Agent files are loaded when a session starts: a new reviewer works after `/reload-plugins` or
a new session.
