/**
 * Source checking for runs and the CLI (docs/v2/ui-design.md §8.2). Git can limit the check to changed
 * lines; untracked files are checked whole. Every source path is resolved through links and must
 * stay inside the directory before it is read.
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

type Target<R> = { root: R; rel: string; abs: string };

/** Assign each path to the first root that contains its real path. */
function resolveTargets<R extends { dir: string }>(roots: { root: R; realDir: string }[], paths: string[], workspace: boolean): Target<R>[] {
  const out: Target<R>[] = [];
  for (const p of paths) {
    let found: Target<R> | null = null;
    let outside = false;
    for (const r of roots) {
      const cand = isAbsolute(p) ? p : resolve(r.root.dir, p);
      const abs = real(cand);
      if (!abs) continue;
      if (!inside(r.realDir, abs)) {
        outside = true;
        continue;
      }
      found = { root: r.root, rel: posix(relative(r.realDir, abs)), abs };
      break;
    }
    if (!found) {
      const where = workspace ? "工作区" : "检查目录";
      throw new HttpError(400, outside ? `${p} 不在${workspace ? "这次运行的" : ""}${where}里：只能查${where}里的文件` : `找不到 ${p}：写${where}里的相对路径`);
    }
    out.push(found);
  }
  return out;
}

function safeBase(base: string) {
  if (!/^[\w./~^@{}-]+$/.test(base) || base.startsWith("-")) throw new HttpError(400, `base 写提交、分支或标签：${base}`);
  return base;
}

/** Changed lines per file since `base` (working tree included), untracked files whole (no ranges). */
async function changedLines(dir: string, base: string, specs: string[], workspace: boolean): Promise<Map<string, [number, number][] | null>> {
  const rev = await gitAsync(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]);
  if (!rev.ok) {
    const detail = rev.stderr.trim().slice(0, 300);
    throw new HttpError(400, workspace ? `工作区里没有提交 ${base}` : `找不到基线提交 ${base}${detail ? `：${detail}` : ""}`);
  }
  // Keep paths relative to the inspected directory, even when it is below the Git root.
  const diff = await gitAsync(dir, [
    "--literal-pathspecs", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "diff",
    "--relative", "--src-prefix=a/", "--dst-prefix=b/", "--no-color", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--inter-hunk-context=0", "-U0", rev.stdout.trim(), "--", ...specs,
  ], { timeoutMs: 60_000 });
  if (!diff.ok) throw new HttpError(500, `git diff 失败：${diff.stderr.slice(0, 300)}`);
  const out = new Map<string, [number, number][] | null>();
  let file: string | null = null;
  let inHunk = false;
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      inHunk = false;
    } else if (!inHunk && line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? null : line.slice(4).replace(/^b\//, "").replace(/\t$/, "");
      if (file && !out.has(file)) out.set(file, []);
    } else if (file && line.startsWith("@@")) {
      inHunk = true;
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) out.get(file)!.push([start, start + count - 1]);
    }
  }
  const untracked = await gitAsync(dir, ["--literal-pathspecs", "-c", "core.fsmonitor=false", "ls-files", "--others", "--exclude-standard", "-z", "--", ...specs]);
  if (untracked.ok) for (const f of untracked.stdout.split("\0").filter(Boolean)) out.set(f, null);
  else if (!workspace) throw new HttpError(500, `git ls-files 失败：${untracked.stderr.slice(0, 300)}`);
  for (const [f, ranges] of out) if (ranges && !ranges.length) out.delete(f);
  return out;
}

/** Files of a kind the check reads under a path (a file itself, or walked), skipping dependency and build folders. */
function walk(abs: string, realDir: string, into: string[], parents = new Set<string>()) {
  if (parents.has(abs) || into.length >= MAX_FILES) return;
  const st = statSync(abs);
  if (st.isFile()) {
    if (fileKind(abs)) into.push(abs);
    return;
  }
  if (!st.isDirectory()) return;
  // A link can point back to an ancestor even when its target stays inside the directory.
  parents.add(abs);
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    if (into.length >= MAX_FILES) break;
    if (e.isDirectory() && (SKIP_DIRS.has(e.name) || e.name.startsWith("."))) continue;
    const p = real(join(abs, e.name));
    if (!p || !inside(realDir, p)) continue;
    walk(p, realDir, into, parents);
  }
  parents.delete(abs);
}

type LintDirectoryArgs = { paths?: string[]; base?: string };
type WorkspacePaths = { targets: Pick<Target<LintRoot>, "rel" | "abs">[] | null; prefix?: string };

/** Check one directory without a run. The run adapter can pass paths it already assigned among workspaces. */
export async function lintDirectory(spec: Spec, dir: string, args: LintDirectoryArgs = {}, workspace?: WorkspacePaths): Promise<LintResult> {
  const realDir = workspace ? dir : real(dir);
  if (!realDir || !statSync(realDir).isDirectory()) throw new HttpError(400, `不是可读的目录：${dir}`);
  const targets = workspace ? workspace.targets : args.paths?.length ? resolveTargets([{ root: { dir }, realDir }], args.paths, false) : null;
  const files: LintFile[] = [];
  const read = (abs: string, rel: string, lines?: [number, number][]) => {
    const p = real(abs);
    if (!p || !inside(realDir, p) || !fileKind(p)) return;
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_BYTES) return;
    files.push({ path: workspace?.prefix ? `${workspace.prefix}/${rel}` : rel, text: readFileSync(p, "utf8"), ...(lines ? { lines } : {}) });
  };
  if (args.base) {
    const changed = await changedLines(realDir, args.base, targets?.map((t) => t.rel || ".") ?? [], !!workspace);
    for (const [rel, lines] of changed) {
      if (files.length >= MAX_FILES) break;
      if (!fileKind(rel)) continue;
      const abs = join(realDir, rel);
      if (existsSync(abs)) read(abs, rel, lines ?? undefined);
    }
  } else {
    if (workspace && !targets) throw new HttpError(400, "没有可比的基线：给 paths 查整个文件，或给 base 只查改动的行");
    const all: string[] = [];
    for (const t of targets ?? [{ abs: realDir }]) walk(t.abs, realDir, all);
    for (const abs of all) read(abs, posix(relative(realDir, abs)));
  }
  return lintSources(files, spec);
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
  const targets = args.paths?.length ? resolveTargets(known, args.paths, true) : null;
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
    const from = base ?? r.root.base ?? null;
    const result = await lintDirectory(spec, r.realDir, { base: args.all ? undefined : from ?? undefined }, {
      targets: mine ?? null,
      prefix: known.length > 1 ? r.root.space : undefined,
    });
    last = result;
    done.push({ space: r.root.space, result });
    const scope = from && !args.all ? `和 ${from.length > 12 && /^[0-9a-f]+$/.test(from) ? from.slice(0, 10) : from} 比的改动行` : "整个文件";
    texts.push(lintText(result, { header: `${known.length > 1 ? `${r.root.space}，` : ""}${scope}` }));
  }
  if (!texts.length) throw new HttpError(400, "paths 不在任何一个工作区里");
  return { text: texts.join("\n\n"), result: known.length === 1 ? last : null, roots: done };
}
