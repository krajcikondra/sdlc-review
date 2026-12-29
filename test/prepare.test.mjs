import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, changedFiles, planReviewers, parsePr, providerOf } from "../lib/prepare.mjs";
import { validate } from "../lib/config.mjs";
import { globToRegExp, matchesAny, setWriterForTests } from "./support.mjs";

const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
const put = (root, path, text) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };

/** origin (bare) with main; a clone on branch feature with changes. */
function repo() {
  const base = mkdtempSync(join(tmpdir(), "review-"));
  const origin = join(base, "origin.git"), work = join(base, "work");
  g(base, "init", "-q", "--bare", "-b", "main", origin);
  g(base, "clone", "-q", origin, work);
  g(work, "checkout", "-q", "-b", "main");
  put(work, "src/Order.php", "<?php class Order {}\n");
  put(work, "CLAUDE.md", "# rules\n");
  put(work, "old.txt", "old\n");
  g(work, "add", "-A"); g(work, "commit", "-q", "-m", "init"); g(work, "push", "-q", "-u", "origin", "main");
  g(work, "remote", "set-head", "origin", "main");
  g(work, "checkout", "-q", "-b", "feature");
  put(work, "src/Order.php", "<?php class Order { public function total() { return 1; } }\n");
  put(work, "src/Invoice.php", "<?php class Invoice {}\n");
  put(work, "composer.lock", "{}\n");
  put(work, "web/app.js", "console.log(1)\n");
  g(work, "mv", "old.txt", "renamed.txt");
  g(work, "add", "-A"); g(work, "commit", "-q", "-m", "feature");
  return { base, origin, work };
}

async function prepare(args) {
  const out = [];
  const restore = setWriterForTests((s) => out.push(s));
  try { await main(args); } finally { restore(); }
  return out.join("");
}

test("branch run: files, skips, size, reviewers, brief", async () => {
  const { work } = repo();
  const r = JSON.parse(await prepare(["--json", "--project", work]));
  assert.equal(r.base, "origin/main");
  assert.equal(r.head, "feature");
  assert.equal(r.size.files, 4, "composer.lock does not count");
  const ctx = JSON.parse(readFileSync(join(r.run, "context.json"), "utf8"));
  assert.deepEqual(ctx.files.find((f) => f.path === "composer.lock").skip, "lock file");
  assert.deepEqual(ctx.files.find((f) => f.path === "renamed.txt"), { path: "renamed.txt", status: "R", from: "old.txt", added: 0, deleted: 0, skip: null });
  assert.deepEqual(ctx.reviewers.map((x) => x.name), ["solid", "architecture", "security"]);
  assert.deepEqual(ctx.skipped, [{ name: "requirements", reason: "needs the task (--task)" }]);
  assert.ok(!ctx.reviewers[0].files.includes("composer.lock"));
  assert.deepEqual(ctx.rules, ["CLAUDE.md"]);
  const brief = readFileSync(join(r.run, "BRIEF.md"), "utf8");
  assert.match(brief, new RegExp(`git -C ${work} diff ${ctx.mergeBase} ${ctx.head.sha}`));
  assert.doesNotMatch(brief, /\{\{/);
  assert.equal(readFileSync(join(work, ".sdlc/review/.gitignore"), "utf8"), "runs/\n");
  assert.equal(g(work, "status", "--porcelain"), "?? .sdlc/", "only the run folder appeared");
});

test("config: same shape for every reviewer, paths, needs task, own agent", async () => {
  const { work } = repo();
  put(work, ".claude/agents/coreview-reviewer.md", "---\nname: coreview-reviewer\n---\n");
  put(work, ".sdlc/review.json", JSON.stringify({
    reviewers: {
      solid: { agent: "review:solid", paths: ["src/**"] },
      security: { agent: "review:security", paths: ["**"], enabled: false },
      requirements: { agent: "review:requirements", paths: ["**"], needs: "task" },
      coreview: { agent: "coreview-reviewer", paths: ["web/**"], model: "sonnet" },
      docs: { agent: "review:solid", paths: ["docs/**"] },
    },
    language: "cs",
  }));
  const r = JSON.parse(await prepare(["--json", "--project", work, "--task", "Add total() to Order"]));
  const ctx = JSON.parse(readFileSync(join(r.run, "context.json"), "utf8"));
  const by = Object.fromEntries(ctx.reviewers.map((x) => [x.name, x]));
  assert.deepEqual(by.solid.files, ["src/Invoice.php", "src/Order.php"]);
  assert.deepEqual(by.coreview, { name: "coreview", agent: "coreview-reviewer", model: "sonnet", files: ["web/app.js"], out: "findings/coreview.json" });
  assert.ok(by.requirements, "runs with a task");
  assert.equal(readFileSync(join(r.run, "task.md"), "utf8"), "Add total() to Order");
  assert.deepEqual(ctx.skipped.map((s) => s.name).sort(), ["docs", "security"]);
  assert.match(readFileSync(join(r.run, "BRIEF.md"), "utf8"), /language "cs"/);
});

test("config errors are listed before anything runs", () => {
  assert.throws(() => validate({ reviewers: { x: { paths: [] }, Bad: { agent: "a:b", paths: ["**"], extra: 1 } }, severity: "fatal", foo: 1 }, null), (e) => {
    for (const s of ['unknown key "foo"', "reviewers.x.agent is required", "reviewers.x.paths is required", "reviewers.Bad: name", 'reviewers.Bad: unknown key "extra"', '"severity" must be']) assert.ok(e.message.includes(s), s);
    return true;
  });
  const root = mkdtempSync(join(tmpdir(), "review-cfg-"));
  assert.throws(() => validate({ reviewers: { mine: { agent: "missing-agent", paths: ["**"] } } }, root), /agent "missing-agent" not found/);
  mkdirSync(join(root, ".claude/agents"), { recursive: true });
  writeFileSync(join(root, ".claude/agents/whatever.md"), "---\nname: missing-agent\ndescription: x\n---\n");
  assert.ok(validate({ reviewers: { mine: { agent: "missing-agent", paths: ["**"] } } }, root).reviewers.mine, "found by its frontmatter name");
});

test("PR run: fetches pull/N/head from origin and uses --base", async () => {
  const { work, origin } = repo();
  const sha = g(work, "rev-parse", "feature");
  g(work, "push", "-q", "origin", "feature");
  g(origin, "update-ref", "refs/pull/7/head", sha);
  g(work, "checkout", "-q", "main");
  process.env.SDLC_REVIEW_NO_CLI = "1";
  try {
    const r = JSON.parse(await prepare(["7", "--json", "--project", work]));
    assert.equal(r.head, "refs/sdlc-review/pr-7");
    assert.equal(r.base, "origin/main");
    assert.equal(r.baseGuessed, true);
    assert.match(r.run, /pr-7$/);
    const r2 = JSON.parse(await prepare(["https://github.com/acme/app/pull/7", "--base", "main", "--json", "--project", work]));
    assert.equal(r2.baseGuessed, false);
    assert.match(r2.run, /pr-7-2$/, "second run of the day gets its own folder");
  } finally { delete process.env.SDLC_REVIEW_NO_CLI; }
});

test("nothing to review", async () => {
  const { work } = repo();
  g(work, "checkout", "-q", "main");
  const out = await prepare(["--project", work]);
  assert.match(out, /Nothing to review/);
  assert.ok(!existsSync(join(work, ".sdlc")));
});

test("batches, --only, globs, PR parsing", () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ path: `src/F${i}.php`, status: "M", skip: null }));
  const cfg = validate({ reviewers: { solid: { agent: "review:solid", paths: ["*.php"] }, security: { agent: "review:security", paths: ["**"] } }, batch_size: 2 }, null);
  const { chosen } = planReviewers(cfg, files, { only: "solid" });
  assert.deepEqual(chosen.map((c) => [c.batch, c.batches, c.files.length, c.out]), [[1, 3, 2, "findings/solid-1.json"], [2, 3, 2, "findings/solid-2.json"], [3, 3, 1, "findings/solid-3.json"]]);
  assert.throws(() => planReviewers(cfg, files, { only: "nope" }), /no reviewer "nope"/);
  assert.ok(matchesAny("src/a/b.php", ["src/**"]) && matchesAny("b.php", ["*.php"]) && matchesAny("x/y/b.php", ["**/*.php"]));
  assert.ok(!globToRegExp("src/*.php").test("src/a/b.php"));
  assert.deepEqual(parsePr("https://gitlab.com/g/sub/app/-/merge_requests/12"), { number: "12", url: "https://gitlab.com/g/sub/app/-/merge_requests/12" });
  assert.equal(parsePr("develop"), null);
  assert.equal(providerOf("git@gitlab.example.com:a/b.git"), "gitlab");
});
