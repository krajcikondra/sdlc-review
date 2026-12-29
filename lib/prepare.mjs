// review-prepare: resolve what to review, collect the changed files, choose the reviewers from
// .sdlc/review.json and write a run folder with context.json and BRIEF.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fail, git, matchesAny, out, parseArgs, run } from "./common.mjs";
import { loadConfig } from "./config.mjs";

export const HELP = `review-prepare - set up a code review run

Usage:
  review-prepare [<base branch> | <PR number> | <PR url>] [--head <ref>] [--base <ref>]
                 [--task <file or text>] [--only name,name] [--severity error|warning|info]
                 [--project <dir>] [--json]

  no target        the current branch (HEAD) against the default branch
  <base branch>    HEAD against that branch (origin/<branch> when it exists)
  <PR number/url>  fetches the PR head (GitHub pull/N/head, GitLab merge-requests/N/head) and its
                   target branch (gh / glab when logged in, else --base or the default branch)

Writes .sdlc/review/runs/<date>-<name>/context.json and BRIEF.md and prints the run folder.
Only committed code is reviewed.`;

// Files that do not count for size and are not given to reviewers.
const SKIP = [
  [/(^|\/)(composer|package-lock|yarn|pnpm-lock|bun|Cargo|Gemfile|poetry|Pipfile)\.lock$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|bun\.lockb?)$/, "lock file"],
  [/baseline[^/]*\.(neon|php|xml|json)$/i, "baseline"],
  [/\.min\.(js|css)$|(^|\/)(dist|build|vendor|node_modules)\//, "build or vendored file"],
  [/(^|\/)__snapshots__\/|\.snap$/, "snapshot"],
];
const RULE_FILES = ["CLAUDE.md", "AGENTS.md", ".github/copilot-instructions.md", "CONTRIBUTING.md", "docs/architecture.md", "ARCHITECTURE.md"];

function slug(s) {
  return String(s).replace(/^refs\/(heads|remotes|sdlc-review)\//, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "head";
}

export function parsePr(target) {
  if (/^\d+$/.test(target)) return { number: target };
  const m = String(target).match(/^https?:\/\/[^/]+\/.+?\/(?:-\/)?(?:pull|pulls|merge_requests|pull-requests)\/(\d+)/);
  return m ? { number: m[1], url: target } : null;
}

export function providerOf(remoteUrl, override) {
  if (override) return override;
  if (/gitlab/i.test(remoteUrl)) return "gitlab";
  if (/bitbucket/i.test(remoteUrl)) return "bitbucket";
  return "github";
}

function refExists(root, ref) {
  return git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true }) !== null;
}

export function defaultBranch(root) {
  const head = git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { allowFail: true });
  if (head) return head.trim().replace("refs/remotes/", "");
  for (const b of ["origin/main", "origin/master", "origin/develop", "main", "master", "develop"]) if (refExists(root, b)) return b;
  fail("Cannot tell the default branch: name the base branch (review-prepare develop).");
}

function resolveBase(root, name) {
  if (refExists(root, `origin/${name}`)) return `origin/${name}`;
  if (refExists(root, name)) return name;
  fail(`Unknown base "${name}": no branch, tag or commit of that name (fetch it first?).`);
}

/** Fetch the PR head into refs/sdlc-review/pr-N and find its target branch. */
function preparePr(root, pr, args, config) {
  const remote = git(root, ["remote", "get-url", "origin"], { allowFail: true })?.trim();
  if (!remote) fail("The repository has no remote origin: review the branch instead (review-prepare <base>).");
  const provider = providerOf(remote, config.provider);
  const local = `refs/sdlc-review/pr-${pr.number}`;
  const source = { github: `refs/pull/${pr.number}/head`, gitlab: `refs/merge-requests/${pr.number}/head` }[provider];
  if (!source) fail(`Bitbucket has no PR refs to fetch: fetch the PR branch and run review-prepare <target branch> --head origin/<PR branch>.`);
  git(root, ["fetch", "--quiet", "origin", `+${source}:${local}`]);
  let base = args.base, guessed = false;
  if (!base && !process.env.SDLC_REVIEW_NO_CLI) {
    if (provider === "github") base = run("gh", ["pr", "view", pr.url || pr.number, "--json", "baseRefName", "--jq", ".baseRefName"], root)?.trim();
    if (provider === "gitlab") {
      const j = run("glab", ["mr", "view", pr.number, "--output", "json"], root);
      try { base = j && JSON.parse(j).target_branch; } catch { base = undefined; }
    }
  }
  if (!base) { base = defaultBranch(root).replace(/^origin\//, ""); guessed = true; }
  git(root, ["fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { allowFail: true });
  return { headRef: local, baseRef: resolveBase(root, base), provider, baseGuessed: guessed };
}

export function changedFiles(root, from, to) {
  const numstat = git(root, ["diff", "--numstat", "-M", "-z", from, to]);
  const status = git(root, ["diff", "--name-status", "-M", "-z", from, to]);
  // -z: numstat "a\td\tpath\0" or for renames "a\td\t\0old\0new\0"; name-status "S\0path\0" or "R100\0old\0new\0".
  const st = [];
  const sp = status.split("\0").filter((x) => x !== "");
  for (let i = 0; i < sp.length; ) {
    const s = sp[i];
    if (/^[RC]/.test(s)) { st.push({ status: s[0], from: sp[i + 1], path: sp[i + 2] }); i += 3; } else { st.push({ status: s[0], path: sp[i + 1] }); i += 2; }
  }
  const ns = [];
  const np = numstat.split("\0");
  for (let i = 0; i < np.length; i++) {
    const rec = np[i];
    if (!rec) continue;
    const [a, d, p] = rec.split("\t");
    if (p === "") { ns.push({ added: a, deleted: d, path: np[i + 2] }); i += 2; } else ns.push({ added: a, deleted: d, path: p });
  }
  return st.map((s) => {
    const n = ns.find((x) => x.path === s.path) || {};
    const binary = n.added === "-";
    const skip = binary ? "binary" : SKIP.find(([re]) => re.test(s.path))?.[1] || null;
    return { path: s.path, status: s.status, ...(s.from ? { from: s.from } : {}), added: binary ? 0 : Number(n.added || 0), deleted: binary ? 0 : Number(n.deleted || 0), skip };
  });
}

export function sizeClass(n) {
  return n <= 10 ? "small" : n <= 30 ? "medium" : "large";
}

/** Reviewer entries for this run: enabled, task present when needed, --only, paths, batches. */
export function planReviewers(config, files, { task, only }) {
  const reviewable = files.filter((f) => !f.skip && f.status !== "D").map((f) => f.path);
  const chosen = [], skipped = [];
  const onlySet = only ? new Set(String(only).split(",").map((s) => s.trim()).filter(Boolean)) : null;
  if (onlySet) for (const n of onlySet) if (!config.reviewers[n]) fail(`--only: no reviewer "${n}" (configured: ${Object.keys(config.reviewers).join(", ")}).`);
  for (const [name, r] of Object.entries(config.reviewers)) {
    if (onlySet && !onlySet.has(name)) continue;
    if (!r.enabled) { skipped.push({ name, reason: "disabled in .sdlc/review.json" }); continue; }
    if (r.needs === "task" && !task) { skipped.push({ name, reason: "needs the task (--task)" }); continue; }
    const mine = reviewable.filter((p) => matchesAny(p, r.paths));
    if (!mine.length) { skipped.push({ name, reason: `no changed file matches ${r.paths.join(", ")}` }); continue; }
    const batches = [];
    for (let i = 0; i < mine.length; i += config.batchSize) batches.push(mine.slice(i, i + config.batchSize));
    batches.forEach((b, i) => chosen.push({
      name, agent: r.agent, ...(r.model ? { model: r.model } : {}),
      ...(batches.length > 1 ? { batch: i + 1, batches: batches.length } : {}),
      files: b, out: `findings/${name}${batches.length > 1 ? `-${i + 1}` : ""}.json`,
    }));
  }
  return { chosen, skipped };
}

function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (values[k] ?? ""));
}

export function newRunDir(root, name) {
  const date = new Date().toISOString().slice(0, 10);
  const base = join(root, ".sdlc", "review", "runs");
  mkdirSync(base, { recursive: true });
  const ignore = join(root, ".sdlc", "review", ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "runs/\n");
  for (let n = 1; ; n++) {
    const dir = join(base, `${date}-${slug(name)}${n > 1 ? `-${n}` : ""}`);
    if (!existsSync(dir)) { mkdirSync(join(dir, "findings"), { recursive: true }); return dir; }
  }
}

export async function main(argv) {
  const args = parseArgs(argv, ["json", "help"]);
  if (args.help || args._[0] === "help") { out(HELP + "\n"); return; }
  const start = resolve(args.project || process.cwd());
  const root = git(start, ["rev-parse", "--show-toplevel"], { allowFail: true })?.trim();
  if (!root) fail(`${start} is not inside a git repository.`);
  const config = loadConfig(root);
  const target = args._[0];
  const pr = target ? parsePr(target) : null;

  let headRef = args.head || "HEAD", baseRef, provider = null, baseGuessed = false;
  if (pr) ({ headRef, baseRef, provider, baseGuessed } = preparePr(root, pr, args, config));
  else baseRef = args.base ? resolveBase(root, args.base) : target ? resolveBase(root, target) : defaultBranch(root);
  if (!refExists(root, headRef)) fail(`Unknown head "${headRef}".`);

  const headSha = git(root, ["rev-parse", headRef]).trim();
  const baseSha = git(root, ["rev-parse", baseRef]).trim();
  const mergeBase = git(root, ["merge-base", baseSha, headSha], { allowFail: true })?.trim();
  if (!mergeBase) fail(`${baseRef} and ${headRef} have no common history.`);
  const headName = headRef === "HEAD" ? (git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() || "HEAD") : headRef;

  const files = changedFiles(root, mergeBase, headSha);
  const counted = files.filter((f) => !f.skip);
  const uncommitted = git(root, ["status", "--porcelain", "--untracked-files=no"]).split("\n").filter(Boolean).length;
  const summary = { files: counted.length, added: counted.reduce((s, f) => s + f.added, 0), deleted: counted.reduce((s, f) => s + f.deleted, 0) };
  summary.class = sizeClass(summary.files);

  if (!counted.length) {
    const nothing = { empty: true, base: baseRef, head: headName, message: `Nothing to review: ${headName} has no changes against ${baseRef}${files.length ? " except skipped files" : ""}.` };
    out((args.json ? JSON.stringify(nothing, null, 1) : nothing.message) + "\n");
    return;
  }

  let taskText = null;
  if (args.task && args.task !== true) taskText = existsSync(resolve(start, args.task)) ? readFileSync(resolve(start, args.task), "utf8") : String(args.task);
  const { chosen, skipped } = planReviewers(config, files, { task: taskText, only: args.only });
  if (!chosen.length) fail(`No reviewer runs on these files: ${skipped.map((s) => `${s.name} (${s.reason})`).join("; ")}.`);

  const rules = [...new Set([...RULE_FILES, ...config.rules])].filter((p) => git(root, ["cat-file", "-e", `${headSha}:${p}`], { allowFail: true }) !== null);
  const missingRules = config.rules.filter((p) => !rules.includes(p));

  const dir = newRunDir(root, pr ? `pr-${pr.number}` : headName);
  if (taskText) writeFileSync(join(dir, "task.md"), taskText);
  const context = {
    schema: 1, created: new Date().toISOString(), root, run: dir,
    target: pr ? { kind: "pr", number: Number(pr.number), url: pr.url || null, provider, baseGuessed } : { kind: "branch" },
    base: { ref: baseRef, sha: baseSha }, head: { ref: headName, sha: headSha }, mergeBase,
    size: summary, uncommittedFiles: uncommitted,
    task: taskText ? join(dir, "task.md") : null,
    rules, missingRules,
    severity: args.severity || config.severity, language: config.language,
    reviewers: chosen, skipped, files,
  };
  writeFileSync(join(dir, "context.json"), JSON.stringify(context, null, 1) + "\n");
  const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "brief.md"), "utf8");
  writeFileSync(join(dir, "BRIEF.md"), fill(template, {
    root, run: dir, baseRef, baseSha: baseSha.slice(0, 12), headRef: headName, headSha, mergeBase,
    sizeLine: `${summary.files} changed file(s), +${summary.added} -${summary.deleted} (${summary.class}); skipped files (lock, baseline, build, binary) are not yours to review.`,
    batchHint: chosen.some((c) => c.batch) ? " and your batch number" : "",
    taskLine: taskText ? `- The task this change implements: \`${join(dir, "task.md")}\`.` : "",
    rulesLine: rules.length ? `- Project rules to read first (at head, \`git show ${headSha.slice(0, 12)}:<file>\`): ${rules.map((r) => `\`${r}\``).join(", ")}.` : "",
    language: config.language === "en" ? "English" : `the language "${config.language}"`,
  }));

  const result = { run: dir, base: baseRef, head: headName, size: summary, uncommittedFiles: uncommitted, baseGuessed,
    reviewers: chosen.map((c) => `${c.name}${c.batch ? ` ${c.batch}/${c.batches}` : ""} (${c.agent}, ${c.files.length} files)`), skipped, missingRules };
  if (args.json) out(JSON.stringify(result, null, 1) + "\n");
  else {
    const lines = [`Run: ${dir}`, `${headName} against ${baseRef}${baseGuessed ? " (target branch guessed: pass --base when wrong)" : ""}: ${summary.files} files, +${summary.added} -${summary.deleted} (${summary.class})`,
      `Reviewers: ${result.reviewers.join(", ")}`];
    if (skipped.length) lines.push(`Skipped: ${skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}`);
    if (uncommitted) lines.push(`Note: ${uncommitted} file(s) have uncommitted changes; only committed code is reviewed.`);
    if (missingRules.length) lines.push(`Note: rules files not found at head: ${missingRules.join(", ")}`);
    out(lines.join("\n") + "\n");
  }
}
