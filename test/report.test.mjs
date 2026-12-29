import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyVerdicts, collect, final } from "../lib/report.mjs";

function runFolder(reviewers, outputs, extra = {}) {
  const run = mkdtempSync(join(tmpdir(), "review-run-"));
  mkdirSync(join(run, "findings"));
  writeFileSync(join(run, "context.json"), JSON.stringify({
    schema: 1, created: "2026-12-29T10:00:00Z", root: "/repo", run,
    target: { kind: "branch" }, base: { ref: "origin/main", sha: "b".repeat(40) }, head: { ref: "feature", sha: "a".repeat(40) },
    size: { files: 3, added: 10, deleted: 2, class: "small" }, severity: "warning", language: "en",
    reviewers, skipped: [{ name: "requirements", reason: "needs the task (--task)" }], files: [], ...extra,
  }));
  for (const [out, content] of Object.entries(outputs)) writeFileSync(join(run, out), typeof content === "string" ? content : JSON.stringify(content));
  return run;
}

const R = (name, out = `findings/${name}.json`) => ({ name, agent: `review:${name}`, files: ["src/A.php"], out });

test("collect: numbers by severity, normalizes, reports missing and invalid", () => {
  const run = runFolder([R("solid"), R("security"), R("architecture"), R("coreview")], {
    "findings/solid.json": [{ rule: "single-responsibility", severity: "warning", file: "src/A.php", line: 10, title: "A does two jobs" }],
    "findings/security.json": { findings: [{ rule: "sql-injection", severity: "ERROR", file: "/repo/src/A.php", line: "42", title: "Query built from input", detail: "d" }, { severity: "major", detail: "Odd. More text." }] },
    "findings/architecture.json": "not json",
  });
  const { findings, status } = collect(run);
  assert.deepEqual(findings.map((f) => [f.id, f.reviewer, f.severity, f.file, f.line]), [
    ["F1", "security", "error", "src/A.php", 42],
    ["F2", "solid", "warning", "src/A.php", 10],
    ["F3", "security", "warning", null, null],
  ]);
  assert.equal(findings[2].title, "Odd.");
  assert.deepEqual(status.map((s) => [s.reviewer, s.state]), [["solid", "ok"], ["security", "ok"], ["architecture", "invalid"], ["coreview", "missing"]]);
  assert.match(status[1].problems[0], /severity "major" → warning/);
  assert.equal(JSON.parse(readFileSync(join(run, "findings.json"), "utf8")).length, 3);
});

test("verdicts: groups merge into the most severe, unproven and superseded go to info, nothing is lost", () => {
  const f = (id, reviewer, severity, line) => ({ id, reviewer, rule: "r", severity, file: "src/A.php", line, title: id, detail: "", suggestion: "" });
  const out = applyVerdicts([f("F1", "security", "error", 1), f("F2", "solid", "warning", 2), f("F3", "architecture", "warning", 1), f("F4", "solid", "warning", 9)], {
    groups: [["F3", "F1"]], unproven: [{ id: "F2", reason: "checked in middleware" }], superseded: [{ id: "F4", by: "F1", reason: "moved" }],
  });
  assert.deepEqual(out.map((x) => [x.id, x.severity]), [["F1", "error"], ["F2", "info"], ["F4", "info"]]);
  assert.deepEqual(out[0].reviewers, ["security", "architecture"]);
  assert.deepEqual(out[0].duplicates, ["F3"]);
  assert.equal(out[1].originalSeverity, "warning");
  assert.match(out[1].notes[0], /checked in middleware/);
  assert.match(out[2].notes[0], /Covered by F1: moved/);
});

test("final: review.json and review.md with threshold, failed and skipped reviewers", () => {
  const run = runFolder([R("solid"), R("security")], {
    "findings/solid.json": [
      { rule: "duplication", severity: "info", file: "src/B.php", line: 3, title: "Small helper duplicated" },
      { rule: "open-closed", severity: "warning", file: "src/A.php", line: 7, title: "Switch over types", detail: "Every new type edits it.", suggestion: "Use a handler map." },
    ],
  });
  collect(run);
  writeFileSync(join(run, "verdicts.json"), JSON.stringify({ unproven: [], groups: [], superseded: [], proven: ["F1", "F2"] }));
  const review = final(run);
  assert.deepEqual(review.summary, { error: 0, warning: 1, info: 1 });
  assert.equal(review.verified, true);
  const md = readFileSync(join(run, "review.md"), "utf8");
  assert.match(md, /# Code review: feature → origin\/main/);
  assert.match(md, /### F1 Switch over types\n\n`src\/A.php:7` · solid · `open-closed`/);
  assert.match(md, /\*\*Fix:\*\* Use a handler map\./);
  assert.match(md, /1 finding\(s\) below "warning" are only in review.json/);
  assert.match(md, /Reviewers without a result: security \(missing\)/);
  assert.match(md, /\| requirements \| \| \| \| skipped: needs the task/);
});

test("final without verdicts says not verified", () => {
  const run = runFolder([R("solid")], { "findings/solid.json": [{ severity: "error", title: "Bug", file: "a.php", line: 1 }] });
  collect(run);
  const review = final(run);
  assert.equal(review.verified, false);
  assert.match(readFileSync(join(run, "review.md"), "utf8"), /NOT verified/);
});
