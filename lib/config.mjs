// .sdlc/review.json: which reviewers run on which files. Every reviewer, built-in or the project's
// own, has the same shape: { "agent", "paths", "model"?, "needs"?, "enabled"? }.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fail, SEVERITIES } from "./common.mjs";

export const CONFIG_PATH = join(".sdlc", "review.json");

export const DEFAULT_REVIEWERS = {
  solid: { agent: "review:solid", paths: ["**"] },
  architecture: { agent: "review:architecture", paths: ["**"] },
  security: { agent: "review:security", paths: ["**"] },
  requirements: { agent: "review:requirements", paths: ["**"], needs: "task" },
};

const REVIEWER_KEYS = new Set(["agent", "paths", "model", "needs", "enabled", "description"]);
const TOP_KEYS = new Set(["reviewers", "rules", "severity", "language", "batch_size", "provider", "$schema"]);
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** Load and validate the config; without a file the four built-in reviewers apply. */
export function loadConfig(root) {
  const file = join(root, CONFIG_PATH);
  let raw = {};
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e) { fail(`${CONFIG_PATH} is not valid JSON: ${e.message}`); }
  }
  return validate(raw, root);
}

export function validate(raw, root) {
  const errors = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(`${CONFIG_PATH} must be a JSON object.`);
  for (const k of Object.keys(raw)) if (!TOP_KEYS.has(k)) errors.push(`unknown key "${k}"`);
  const reviewers = raw.reviewers === undefined ? DEFAULT_REVIEWERS : raw.reviewers;
  if (typeof reviewers !== "object" || reviewers === null || Array.isArray(reviewers)) errors.push(`"reviewers" must be an object of name → { agent, paths }`);
  const out = {};
  for (const [name, r] of Object.entries(reviewers || {})) {
    const where = `reviewers.${name}`;
    if (!NAME.test(name)) errors.push(`${where}: name must be lower case letters, digits, - or _`);
    if (typeof r !== "object" || r === null || Array.isArray(r)) { errors.push(`${where} must be an object`); continue; }
    for (const k of Object.keys(r)) if (!REVIEWER_KEYS.has(k)) errors.push(`${where}: unknown key "${k}"`);
    if (typeof r.agent !== "string" || !r.agent) errors.push(`${where}.agent is required (a plugin agent like review:solid or a project agent from .claude/agents/)`);
    if (!Array.isArray(r.paths) || !r.paths.length || r.paths.some((p) => typeof p !== "string" || !p)) errors.push(`${where}.paths is required: a list of globs such as ["src/**"]`);
    if (r.needs !== undefined && r.needs !== "task") errors.push(`${where}.needs can only be "task"`);
    if (r.enabled !== undefined && typeof r.enabled !== "boolean") errors.push(`${where}.enabled must be true or false`);
    if (r.model !== undefined && typeof r.model !== "string") errors.push(`${where}.model must be a string`);
    if (typeof r.agent === "string" && r.agent && !r.agent.includes(":") && root && !agentFile(root, r.agent)) {
      errors.push(`${where}: agent "${r.agent}" not found in .claude/agents/ of the project or ~/.claude/agents/ (create it with /review:add-reviewer)`);
    }
    out[name] = { ...r, enabled: r.enabled !== false };
  }
  if (raw.rules !== undefined && (!Array.isArray(raw.rules) || raw.rules.some((p) => typeof p !== "string"))) errors.push(`"rules" must be a list of file paths`);
  if (raw.severity !== undefined && !SEVERITIES.includes(raw.severity)) errors.push(`"severity" must be one of ${SEVERITIES.join(", ")}`);
  if (raw.batch_size !== undefined && !(Number.isInteger(raw.batch_size) && raw.batch_size > 0)) errors.push(`"batch_size" must be a positive integer`);
  if (errors.length) fail(`${CONFIG_PATH} has ${errors.length} problem(s):\n- ${errors.join("\n- ")}`);
  return {
    reviewers: out,
    rules: raw.rules || [],
    severity: raw.severity || "warning",
    language: raw.language || "en",
    batchSize: raw.batch_size || 40,
    provider: raw.provider,
  };
}

/** The file of a project or user agent: by file name, or by the `name:` in its frontmatter. */
export function agentFile(root, agent) {
  for (const dir of [join(root, ".claude", "agents"), join(homedir(), ".claude", "agents")]) {
    if (!existsSync(dir)) continue;
    const direct = join(dir, `${agent}.md`);
    if (existsSync(direct)) return direct;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".md")) continue;
      const head = readFileSync(join(dir, f), "utf8").slice(0, 2000);
      const m = head.match(/^---\n[\s\S]*?^name:\s*["']?([^"'\n]+?)["']?\s*$/m);
      if (m && m[1] === agent) return join(dir, f);
    }
  }
  return null;
}
