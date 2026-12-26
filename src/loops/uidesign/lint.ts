/**
 * Source checking for runs and the CLI (docs/v2/loops/ui-design.md §8.2). Git can limit the check to changed
 * lines; untracked files are checked whole. Every source path is resolved through links and must
 * stay inside the directory before it is read.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { App } from "../../core/app.ts";
import { gitAsync } from "../../core/git.ts";
import { HttpError } from "../../core/util.ts";
import { lintSources, lintText, type LintFile, type LintResult } from "./check/source-lint.ts";
import { fileKind } from "./check/scan.ts";
import { loadSpec, loadSpecNamed, SpecError, spaceSpecs, specNameFor, type SpecWhere } from "./spec.ts";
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
/** Whether tests gave a spec (then every check uses it, whatever the space's settings). */
export const lintSpecOverridden = () => !!specOverride;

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
/** A file read for the check, and its path in the directory (what a spec's `paths` are matched against). */
type Collected = { file: LintFile; rel: string };

/** The files of a kind the check reads: changed lines since `args.base`, or whole files under the paths. */
async function collectFiles(dir: string, args: LintDirectoryArgs, workspace?: WorkspacePaths): Promise<Collected[]> {
  const realDir = workspace ? dir : real(dir);
  if (!realDir || !statSync(realDir).isDirectory()) throw new HttpError(400, `不是可读的目录：${dir}`);
  const targets = workspace ? workspace.targets : args.paths?.length ? resolveTargets([{ root: { dir }, realDir }], args.paths, false) : null;
  const files: Collected[] = [];
  const read = (abs: string, rel: string, lines?: [number, number][]) => {
    const p = real(abs);
    if (!p || !inside(realDir, p) || !fileKind(p)) return;
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_BYTES) return;
    files.push({ rel, file: { path: workspace?.prefix ? `${workspace.prefix}/${rel}` : rel, text: readFileSync(p, "utf8"), ...(lines ? { lines } : {}) } });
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
  return files;
}

/** Check one directory without a run. The run adapter can pass paths it already assigned among workspaces. */
export async function lintDirectory(spec: Spec, dir: string, args: LintDirectoryArgs = {}, workspace?: WorkspacePaths): Promise<LintResult> {
  return lintSources((await collectFiles(dir, args, workspace)).map((c) => c.file), spec);
}

/** Which spec a file is checked with (by its path in the directory; null: none), and a spec by name (null: not in the library; throws SpecError). */
export type SpecPicker = { pick: (rel: string) => { name: string; label?: string } | null | Promise<{ name: string; label?: string } | null>; load: (name: string) => Spec | null };

/** The files checked with one spec: how many, and why not when the spec did not read. */
export type SpecGroup = { spec: string; label?: string; files: number; error?: string };
export type GroupedLint = {
  /** The groups' results together; null when no file had a spec that read. */
  result: LintResult | null;
  groups: (SpecGroup & { result?: LintResult })[];
  /** Files no spec covers: not checked. */
  unmatched: string[];
};

/** A space's specs as a picker: each file by `uidesign.specs`, else `uidesign.spec`. */
export function spacePicker(app: App, space: string): SpecPicker {
  return {
    pick: async (rel) => {
      const c = await specNameFor(app, space, { file: rel });
      return c ? { name: c.name, ...(c.label ? { label: c.label } : {}) } : null;
    },
    load: (name) => loadSpecNamed(app, name),
  };
}

const LEVEL_ORDER = { error: 0, warn: 1, design: 2 };

/** Check files grouped by the spec each one is picked for; files no spec covers are left out and listed. */
export async function lintGrouped(files: Collected[], picker: SpecPicker): Promise<GroupedLint> {
  const byName = new Map<string, { label?: string; files: Collected[] }>();
  const unmatched: string[] = [];
  for (const c of files) {
    const p = await picker.pick(c.rel);
    if (!p) {
      unmatched.push(c.file.path);
      continue;
    }
    const g = byName.get(p.name) ?? { ...(p.label ? { label: p.label } : {}), files: [] };
    g.files.push(c);
    byName.set(p.name, g);
  }
  const groups: GroupedLint["groups"] = [];
  const merged: LintResult = { findings: [], files: 0, unchecked: [] };
  let any = false;
  for (const [name, g] of byName) {
    const head: SpecGroup = { spec: name, ...(g.label ? { label: g.label } : {}), files: g.files.length };
    let spec: Spec | null;
    try {
      spec = picker.load(name);
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      groups.push({ ...head, error: `设计规范读不了：${e.message}` });
      continue;
    }
    if (!spec) {
      groups.push({ ...head, error: `规范库里没有 ${name}` });
      continue;
    }
    const result = lintSources(g.files.map((c) => c.file), spec);
    any = true;
    merged.findings.push(...result.findings);
    merged.files += result.files;
    for (const u of result.unchecked) if (!merged.unchecked.includes(u)) merged.unchecked.push(u);
    groups.push({ ...head, result });
  }
  merged.findings.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
  return { result: any ? merged : null, groups, unmatched };
}

/** The text of a grouped check: each spec's part under its own header, then the files no spec covers. */
export function groupedText(g: GroupedLint, header: string): string {
  const parts: string[] = [];
  for (const x of g.groups) {
    const head = `${header ? `${header}，` : ""}规范 ${x.spec}${x.label ? `（${x.label}）` : ""}`;
    if (x.result) parts.push(lintText(x.result, { header: head }));
    else parts.push(`${head}：${x.files} 个文件没有检查。${x.error ?? ""}`);
  }
  if (g.unmatched.length) {
    const shown = g.unmatched.slice(0, 10).join("、");
    parts.push(`${header ? `${header}：` : ""}另有 ${g.unmatched.length} 个文件没有对应的设计规范，没有查：${shown}${g.unmatched.length > 10 ? " 等" : ""}`);
  }
  if (!parts.length) parts.push(`${header ? `${header}：` : ""}没有要查的文件。`);
  return parts.join("\n\n");
}

/** Check one directory with a picker (the CLI's `--space`): files grouped by their spec. */
export async function lintDirectoryBy(picker: SpecPicker, dir: string, args: LintDirectoryArgs = {}): Promise<GroupedLint> {
  return lintGrouped(await collectFiles(dir, args), picker);
}

/** The spec a space's check uses (what tests give, else loadSpec): null without one; throws SpecError when it does not read. */
export async function lintSpecOf(app: App, space: string, where?: SpecWhere): Promise<Spec | null> {
  return specOverride ? specOverride(app, space) : await loadSpec(app, space, where);
}

/**
 * One workspace's result: `result` null when it was not checked (`note` says why: no spec, a spec that
 * does not read). `spec`: the spec (or specs, comma-joined) it was checked with; `groups` and `unmatched`
 * when the space has specs for some folders (`uidesign.specs`) and the files were checked by them.
 */
export type RootLint = { space: string; result: LintResult | null; note?: "no-spec" | "spec-error"; spec?: string; groups?: SpecGroup[]; unmatched?: number };

/**
 * Check the workspaces: changed lines since each one's base (or `args.base`), limited to `args.paths`
 * when given; with `args.all`, or without a base, whole files under `args.paths`. A space with specs
 * for some folders (`uidesign.specs`) has each file checked with its own spec; files none covers are
 * not checked, and said.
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
    const from = base ?? r.root.base ?? null;
    const scope = from && !args.all ? `和 ${from.length > 12 && /^[0-9a-f]+$/.test(from) ? from.slice(0, 10) : from} 比的改动行` : "整个文件";
    const lead = known.length > 1 ? `${r.root.space}，` : "";
    const dirArgs = { base: args.all ? undefined : from ?? undefined };
    const where = { targets: mine ?? null, prefix: known.length > 1 ? r.root.space : undefined };
    // Specs for some folders: each file by its own (tests that give one spec keep to it).
    if (!specOverride && (await spaceSpecs(app, r.root.space)).some((s) => !s.default)) {
      const g = await lintGrouped(await collectFiles(r.realDir, dirArgs, where), spacePicker(app, r.root.space));
      const errored = g.groups.filter((x) => x.error);
      const used = g.groups.filter((x) => x.result).map((x) => x.spec);
      done.push({
        space: r.root.space, result: g.result, spec: (used.length ? used : g.groups.map((x) => x.spec)).join(","),
        groups: g.groups.map(({ result: _r, ...x }) => x), unmatched: g.unmatched.length,
        ...(!g.result ? { note: errored.length ? "spec-error" as const : "no-spec" as const } : {}),
      });
      if (g.result) last = g.result;
      texts.push(groupedText(g, `${lead}${scope}`));
      continue;
    }
    let spec: Spec | null;
    try {
      spec = await lintSpecOf(app, r.root.space);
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
    const result = await lintDirectory(spec, r.realDir, dirArgs, where);
    last = result;
    done.push({ space: r.root.space, result, spec: (await specNameFor(app, r.root.space))?.name ?? spec.name });
    texts.push(lintText(result, { header: `${lead}${scope}` }));
  }
  if (!texts.length) throw new HttpError(400, "paths 不在任何一个工作区里");
  return { text: texts.join("\n\n"), result: known.length === 1 ? last : null, roots: done };
}
