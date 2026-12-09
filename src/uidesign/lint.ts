/**
 * `uidesign_lint` (docs/v2/ui-design.md §8.2): the source check over a run's own workspaces. Which
 * files and lines come from Git (the changes since the delegation's base, untracked files whole);
 * the check itself is the pure `lintSources`. Nothing outside the workspaces is read: every path is
 * resolved through links and must stay inside its workspace.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { App } from "../core/app.ts";
import { gitAsync } from "../core/git.ts";
import { HttpError } from "../core/util.ts";
import { lintSources, lintText, type LintFile, type LintResult } from "./check/source-lint.ts";
import { fileKind } from "./check/scan.ts";
import { loadSpec, SpecError } from "./spec.ts";
import type { Spec } from "./types.ts";

/** A workspace to check: its directory, the space it is a checkout of, the commit its changes start from. */
export type LintRoot = { dir: string; space: string; base?: string | null };
export type LintArgs = { paths?: string[]; base?: string; all?: boolean };

const MAX_FILES = 3000;
const MAX_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".nuxt", ".output", "out", "vendor"]);

let specOverride: ((app: App, space: string) => Spec | null) | null = null;
/** Tests give a spec here (loadSpec has none until the spec library reads them). */
export function setLintSpecForTests(fn: ((app: App, space: string) => Spec | null) | null) {
  specOverride = fn;
}

function real(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function inside(base: string, p: string) {
  return p === base || p.startsWith(base.endsWith(sep) ? base : base + sep);
}

const posix = (p: string) => p.split(sep).join("/");

type Target = { root: LintRoot; realDir: string; rel: string; abs: string };

/** The asked paths, each in the workspace it is found in; refused when it resolves outside them. */
function resolveTargets(roots: { root: LintRoot; realDir: string }[], paths: string[]): Target[] {
  const out: Target[] = [];
  for (const p of paths) {
    let found: Target | null = null;
    let outside = false;
    for (const r of roots) {
      const cand = isAbsolute(p) ? p : resolve(r.root.dir, p);
      const abs = real(cand);
      if (!abs) continue;
      if (!inside(r.realDir, abs)) {
        outside = true;
        continue;
      }
      found = { root: r.root, realDir: r.realDir, rel: posix(relative(r.realDir, abs)), abs };
      break;
    }
    if (!found) throw new HttpError(400, outside ? `${p} 不在这次运行的工作区里：只能查工作区里的文件` : `找不到 ${p}：写工作区里的相对路径`);
    out.push(found);
  }
  return out;
}

function safeBase(base: string) {
  if (!/^[\w./~^@{}-]+$/.test(base) || base.startsWith("-")) throw new HttpError(400, `base 写提交、分支或标签：${base}`);
  return base;
}

/** Changed lines per file since `base` (working tree included), untracked files whole (no ranges). */
async function changedLines(dir: string, base: string, specs: string[]): Promise<Map<string, [number, number][] | null>> {
  const ok = await gitAsync(dir, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (!ok.ok) throw new HttpError(400, `工作区里没有提交 ${base}`);
  const diff = await gitAsync(dir, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", base, "--", ...specs], { timeoutMs: 60_000 });
  if (!diff.ok) throw new HttpError(500, `git diff 失败：${diff.stderr.slice(0, 300)}`);
  const out = new Map<string, [number, number][] | null>();
  let file: string | null = null;
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? null : line.slice(4).replace(/^b\//, "").replace(/\t$/, "");
      if (file && !out.has(file)) out.set(file, []);
    } else if (file && line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) out.get(file)!.push([start, start + count - 1]);
    }
  }
  const untracked = await gitAsync(dir, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z", "--", ...specs]);
  if (untracked.ok) for (const f of untracked.stdout.split("\0").filter(Boolean)) out.set(f, null);
  for (const [f, ranges] of out) if (ranges && !ranges.length) out.delete(f);
  return out;
}

/** Files of a kind the check reads under a path (a file itself, or walked), skipping dependency and build folders. */
function walk(abs: string, realDir: string, into: string[]) {
  const st = statSync(abs);
  if (st.isFile()) {
    if (fileKind(abs)) into.push(abs);
    return;
  }
  if (!st.isDirectory()) return;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    if (into.length >= MAX_FILES) return;
    if (e.isDirectory() && (SKIP_DIRS.has(e.name) || e.name.startsWith("."))) continue;
    const p = real(join(abs, e.name));
    if (!p || !inside(realDir, p)) continue;
    walk(p, realDir, into);
  }
}

/** The spec a space's check uses (what tests give, else loadSpec): null without one; throws SpecError when it does not read. */
export function lintSpecOf(app: App, space: string): Spec | null {
  return (specOverride ?? loadSpec)(app, space);
}

/** One workspace's result: `result` null when it was not checked (`note` says why: no spec, a spec that does not read). */
export type RootLint = { space: string; result: LintResult | null; note?: "no-spec" | "spec-error" };

/**
 * Check the workspaces: changed lines since each one's base (or `args.base`), limited to `args.paths`
 * when given; with `args.all`, or without a base, whole files under `args.paths`.
 */
export async function lintWorkspaces(app: App, roots: LintRoot[], args: LintArgs): Promise<{ text: string; result: LintResult | null; roots: RootLint[] }> {
  if (!roots.length) throw new HttpError(400, "uidesign_lint 只能在带工作区的运行里用（交办编码、评审、原型）");
  const known = roots.flatMap((root) => {
    const realDir = real(root.dir);
    return realDir ? [{ root, realDir }] : [];
  });
  if (!known.length) throw new HttpError(400, "这次运行的工作区已经不在了");
  const targets = args.paths?.length ? resolveTargets(known, args.paths) : null;
  const base = args.base ? safeBase(args.base) : null;

  const texts: string[] = [];
  const done: RootLint[] = [];
  let last: LintResult | null = null;
  for (const r of known) {
    const mine = targets?.filter((t) => t.root === r.root);
    if (targets && !mine!.length) continue;
    let spec: Spec | null;
    try {
      spec = lintSpecOf(app, r.root.space);
    } catch (e) {
      // A spec that does not read is said, not passed over as “no spec”: the check would let everything through.
      if (!(e instanceof SpecError)) throw e;
      texts.push(`${known.length > 1 ? `${r.root.space}：` : ""}设计规范读不了，没有检查。${e.message}`);
      done.push({ space: r.root.space, result: null, note: "spec-error" });
      continue;
    }
    if (!spec) {
      texts.push(`${known.length > 1 ? `${r.root.space}：` : ""}这个空间还没有设计规范，没有检查。`);
      done.push({ space: r.root.space, result: null, note: "no-spec" });
      continue;
    }
    const files: LintFile[] = [];
    const from = base ?? r.root.base ?? null;
    const label = (rel: string) => (known.length > 1 ? `${r.root.space}/${rel}` : rel);
    const read = (abs: string, rel: string, lines?: [number, number][]) => {
      const p = real(abs);
      if (!p || !inside(r.realDir, p) || !fileKind(p)) return;
      const st = statSync(p);
      if (!st.isFile() || st.size > MAX_BYTES) return;
      files.push({ path: label(rel), text: readFileSync(p, "utf8"), ...(lines ? { lines } : {}) });
    };
    if (from && !args.all) {
      const changed = await changedLines(r.realDir, from, mine?.map((t) => t.rel || ".") ?? []);
      for (const [rel, lines] of changed) {
        if (files.length >= MAX_FILES) break;
        if (!fileKind(rel)) continue;
        const abs = join(r.realDir, rel);
        if (existsSync(abs)) read(abs, rel, lines ?? undefined);
      }
    } else {
      if (!mine) throw new HttpError(400, "没有可比的基线：给 paths 查整个文件，或给 base 只查改动的行");
      const all: string[] = [];
      for (const t of mine) walk(t.abs, r.realDir, all);
      for (const abs of all.slice(0, MAX_FILES)) read(abs, posix(relative(r.realDir, abs)));
    }
    const result = lintSources(files, spec);
    last = result;
    done.push({ space: r.root.space, result });
    const scope = from && !args.all ? `和 ${from.length > 12 && /^[0-9a-f]+$/.test(from) ? from.slice(0, 10) : from} 比的改动行` : "整个文件";
    texts.push(lintText(result, { header: `${known.length > 1 ? `${r.root.space}，` : ""}${scope}` }));
  }
  if (!texts.length) throw new HttpError(400, "paths 不在任何一个工作区里");
  return { text: texts.join("\n\n"), result: known.length === 1 ? last : null, roots: done };
}
