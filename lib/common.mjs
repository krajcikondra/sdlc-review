// Shared helpers: arguments, git, globs, errors.
import { spawnSync } from "node:child_process";

export class ReviewError extends Error {}

export function fail(message) {
  throw new ReviewError(message);
}

export function parseArgs(argv, booleans = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      if (booleans.includes(key) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) out[key] = true;
      else out[key] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

/** Run git in `cwd`. Returns stdout; throws a ReviewError with git's message unless `allowFail`. */
export function git(cwd, args, { allowFail = false, input } = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input });
  if (r.status !== 0) {
    if (allowFail) return null;
    fail(`git ${args.join(" ")}: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" ")}`);
  }
  return r.stdout;
}

export function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
}

/**
 * Glob → RegExp for repository paths: `**` any depth (also none), `*` within one folder,
 * `?` one character. A pattern without "/" matches the file name at any depth ("*.php").
 */
export function globToRegExp(glob) {
  let g = glob.replace(/^\.\//, "");
  if (!g.includes("/")) g = `**/${g}`;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path, globs) {
  return globs.some((g) => globToRegExp(g).test(path));
}

export async function runMain(main, argv) {
  try {
    await main(argv);
  } catch (e) {
    if (e instanceof ReviewError) {
      process.stderr.write(`Error: ${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }
}

export const SEVERITIES = ["error", "warning", "info"];

let writeOut = (s) => process.stdout.write(s);

/** Everything the scripts print goes through here (tests redirect it). */
export function out(text) {
  writeOut(text);
}

export function setWriter(fn) {
  const prev = writeOut;
  writeOut = fn;
  return () => { writeOut = prev; };
}
