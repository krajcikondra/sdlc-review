// review-report: collect the reviewers' findings (numbered for the verifier), then apply the
// verifier's verdicts and write review.json and review.md. No finding is ever dropped: an unproven
// or superseded one goes down to info with the reason.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { fail, out, parseArgs, SEVERITIES } from "./common.mjs";

export const HELP = `review-report - findings of a review run

Usage:
  review-report collect <run>   check every reviewer's output, number the findings → findings.json
  review-report final <run>     apply verdicts.json (if any) → review.json and review.md
Add --json for machine output.`;

const rank = (s) => SEVERITIES.indexOf(s);

/** Most severe first, then by file (findings without a file last) and line. */
function byPlace(a, b) {
  return rank(a.severity) - rank(b.severity) || (a.file === null) - (b.file === null) ||
    String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { return { __error: e.message }; }
}

function loadContext(run) {
  const p = join(run, "context.json");
  if (!existsSync(p)) fail(`${run} is not a review run (no context.json).`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function normalize(raw, ctx, problems, where) {
  const f = {};
  const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
  f.rule = str(raw.rule) || "unspecified";
  f.severity = SEVERITIES.includes(str(raw.severity).toLowerCase()) ? str(raw.severity).toLowerCase() : "warning";
  if (!SEVERITIES.includes(str(raw.severity).toLowerCase())) problems.push(`${where}: severity "${raw.severity}" → warning`);
  let file = str(raw.file);
  if (file && isAbsolute(file)) file = relative(ctx.root, file);
  f.file = file || null;
  const line = Number.parseInt(raw.line, 10);
  f.line = Number.isFinite(line) && line > 0 ? line : null;
  f.title = str(raw.title) || str(raw.detail).split(/(?<=\.)\s/)[0] || "(no title)";
  f.detail = str(raw.detail);
  f.suggestion = str(raw.suggestion);
  if (!f.title && !f.detail) return null;
  return f;
}

/** Read findings/<out> of every planned reviewer. Returns { findings, status }. */
export function collect(run) {
  const ctx = loadContext(run);
  const status = [], all = [];
  for (const r of ctx.reviewers) {
    const label = r.batch ? `${r.name} ${r.batch}/${r.batches}` : r.name;
    const p = join(run, r.out);
    if (!existsSync(p)) { status.push({ reviewer: label, name: r.name, out: r.out, state: "missing", findings: 0 }); continue; }
    const data = readJson(p);
    const list = Array.isArray(data) ? data : Array.isArray(data?.findings) ? data.findings : null;
    if (!list) { status.push({ reviewer: label, name: r.name, out: r.out, state: "invalid", error: data.__error || "not a JSON array", findings: 0 }); continue; }
    const problems = [];
    let n = 0;
    list.forEach((raw, i) => {
      if (!raw || typeof raw !== "object") { problems.push(`item ${i + 1} is not an object`); return; }
      const f = normalize(raw, ctx, problems, `item ${i + 1}`);
      if (f) { all.push({ reviewer: r.name, ...f }); n++; }
    });
    status.push({ reviewer: label, name: r.name, out: r.out, state: "ok", findings: n, ...(problems.length ? { problems } : {}) });
  }
  all.sort((a, b) => byPlace(a, b));
  const findings = all.map((f, i) => ({ id: `F${i + 1}`, ...f }));
  writeFileSync(join(run, "findings.json"), JSON.stringify(findings, null, 1) + "\n");
  writeFileSync(join(run, "reviewers.json"), JSON.stringify(status, null, 1) + "\n");
  return { ctx, findings, status };
}

/**
 * Apply verdicts { unproven: [{id, reason}], groups: [[id, id, ...]], superseded: [{id, by, reason}] }.
 * Groups merge into the most severe member; unproven and superseded go down to info with a note.
 */
export function applyVerdicts(findings, verdicts) {
  const byId = new Map(findings.map((f) => [f.id, { ...f, reviewers: [f.reviewer], duplicates: [], notes: [] }]));
  const merged = new Set();
  for (const group of verdicts?.groups || []) {
    const members = group.map((id) => byId.get(id)).filter(Boolean);
    if (members.length < 2) continue;
    members.sort((a, b) => rank(a.severity) - rank(b.severity) || a.id.localeCompare(b.id, undefined, { numeric: true }));
    const [keep, ...rest] = members;
    for (const m of rest) {
      keep.duplicates.push(m.id);
      for (const r of m.reviewers) if (!keep.reviewers.includes(r)) keep.reviewers.push(r);
      merged.add(m.id);
    }
  }
  for (const u of verdicts?.unproven || []) {
    const f = byId.get(u.id);
    if (!f || merged.has(u.id)) continue;
    if (f.severity !== "info") f.originalSeverity = f.severity;
    f.severity = "info";
    f.verdict = "unproven";
    f.notes.push(`Not confirmed by the verifier: ${u.reason || "no reason given"}`);
  }
  for (const s of verdicts?.superseded || []) {
    const f = byId.get(s.id);
    if (!f || merged.has(s.id) || f.verdict === "unproven") continue;
    if (f.severity !== "info") f.originalSeverity = f.severity;
    f.severity = "info";
    f.verdict = "superseded";
    f.notes.push(`Covered by ${s.by || "another finding"}: ${s.reason || "fixing that one changes this code anyway"}`);
  }
  const out = [...byId.values()].filter((f) => !merged.has(f.id));
  out.sort((a, b) => byPlace(a, b));
  return out;
}

function where(f) {
  return f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : "(whole change)";
}

export function renderMarkdown(ctx, findings, status, threshold, verified) {
  const shown = findings.filter((f) => rank(f.severity) <= rank(threshold));
  const hidden = findings.length - shown.length;
  const count = (s) => findings.filter((f) => f.severity === s).length;
  const out = [
    `# Code review: ${ctx.head.ref} → ${ctx.base.ref}`,
    "",
    `${ctx.created.slice(0, 10)} · ${ctx.size.files} files, +${ctx.size.added} -${ctx.size.deleted} (${ctx.size.class}) · head \`${ctx.head.sha.slice(0, 12)}\`${ctx.target.kind === "pr" ? ` · PR #${ctx.target.number}` : ""}`,
    "",
    `**${count("error")} error, ${count("warning")} warning, ${count("info")} info**${verified ? "" : " · findings NOT verified (the verifier did not run)"}`,
    "",
  ];
  const failed = status.filter((s) => s.state !== "ok");
  if (failed.length) out.push(`> Reviewers without a result: ${failed.map((s) => `${s.reviewer} (${s.state}${s.error ? `: ${s.error}` : ""})`).join(", ")}`, "");
  for (const sev of SEVERITIES) {
    const list = shown.filter((f) => f.severity === sev);
    if (!list.length) continue;
    out.push(`## ${sev === "error" ? "Errors" : sev === "warning" ? "Warnings" : "Info"} (${list.length})`, "");
    for (const f of list) {
      out.push(`### ${f.id} ${f.title}`, "", `${where(f)} · ${f.reviewers.join(", ")} · \`${f.rule}\`${f.duplicates.length ? ` · also ${f.duplicates.join(", ")}` : ""}${f.originalSeverity ? ` · was ${f.originalSeverity}` : ""}`, "");
      if (f.detail) out.push(f.detail, "");
      if (f.suggestion) out.push(`**Fix:** ${f.suggestion}`, "");
      for (const n of f.notes) out.push(`> ${n}`, "");
    }
  }
  if (hidden) out.push(`${hidden} finding(s) below "${threshold}" are only in review.json.`, "");
  out.push("## Reviewers", "", "| Reviewer | Agent | Files | Findings | Result |", "|---|---|---|---|---|");
  for (const s of status) {
    const r = ctx.reviewers.find((x) => x.out === s.out);
    out.push(`| ${s.reviewer} | ${r?.agent || ""} | ${r?.files.length ?? ""} | ${s.findings} | ${s.state}${s.problems ? ` (${s.problems.length} fixed up)` : ""} |`);
  }
  for (const s of ctx.skipped || []) out.push(`| ${s.name} | | | | skipped: ${s.reason} |`);
  return out.join("\n") + "\n";
}

export function final(run) {
  const ctx = loadContext(run);
  if (!existsSync(join(run, "findings.json"))) collect(run);
  const findings = JSON.parse(readFileSync(join(run, "findings.json"), "utf8"));
  const status = JSON.parse(readFileSync(join(run, "reviewers.json"), "utf8"));
  const vPath = join(run, "verdicts.json");
  let verdicts = null, verified = findings.length === 0;
  if (existsSync(vPath)) {
    verdicts = readJson(vPath);
    if (verdicts.__error) fail(`verdicts.json is not valid JSON: ${verdicts.__error}`);
    verified = true;
  }
  const result = applyVerdicts(findings, verdicts);
  const summary = Object.fromEntries(SEVERITIES.map((s) => [s, result.filter((f) => f.severity === s).length]));
  const review = { schema: 1, base: ctx.base, head: ctx.head, size: ctx.size, threshold: ctx.severity, verified, summary, reviewers: status, skipped: ctx.skipped, findings: result };
  writeFileSync(join(run, "review.json"), JSON.stringify(review, null, 1) + "\n");
  writeFileSync(join(run, "review.md"), renderMarkdown(ctx, result, status, ctx.severity, verified));
  return review;
}

export async function main(argv) {
  const args = parseArgs(argv, ["json", "help"]);
  const [cmd, run] = args._;
  if (!cmd || args.help || cmd === "help") { out(HELP + "\n"); return; }
  if (!run) fail(`${cmd} needs the run folder.`);
  if (cmd === "collect") {
    const { findings, status } = collect(run);
    const redo = status.filter((s) => s.state !== "ok");
    const data = { findings: findings.length, bySeverity: Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])), reviewers: status, rerun: redo.map((s) => s.reviewer) };
    out((args.json ? JSON.stringify(data, null, 1) : [
      `${findings.length} finding(s): ${SEVERITIES.map((s) => `${data.bySeverity[s]} ${s}`).join(", ")} → ${join(run, "findings.json")}`,
      ...status.map((s) => `  ${s.reviewer}: ${s.state}${s.state === "ok" ? ` (${s.findings})` : s.error ? ` (${s.error})` : ""}${s.problems ? `, fixed up: ${s.problems.join("; ")}` : ""}`),
      ...(redo.length ? [`Rerun once: ${redo.map((s) => `${s.reviewer} → ${s.out}`).join(", ")}`] : []),
    ].join("\n")) + "\n");
    return;
  }
  if (cmd === "final") {
    const review = final(run);
    const s = review.summary;
    out((args.json ? JSON.stringify({ summary: s, verified: review.verified, report: join(run, "review.md") }, null, 1) : [
      `${s.error} error, ${s.warning} warning, ${s.info} info${review.verified ? "" : " (not verified)"}`,
      ...review.findings.filter((f) => f.severity === "error").map((f) => `  ${f.id} ${f.title} (${f.file || "-"}${f.line ? `:${f.line}` : ""})`),
      `Report: ${join(run, "review.md")}`,
    ].join("\n")) + "\n");
    return;
  }
  fail(`Unknown command "${cmd}".\n\n${HELP}`);
}
