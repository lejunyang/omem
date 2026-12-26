import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { git } from "../../../core/git.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import type { WorktreeRef } from "./worktree-index.ts";
import { workDirOf } from "./workspaces.ts";

/**
 * Reading a delegation's worktrees through `code_workspace`, for an Agent that is not on this machine: the
 * outside Agent coding there (peer-code.ts), and a review session running on another device's AI
 * (review/review-chain.ts), which has no checkout of its own.
 */

type Tree = Pick<WorktreeRef, "space" | "path" | "base"> & Partial<WorktreeRef>;
type Read = { action: string; path?: string; from?: number; pattern?: string; git?: string };

const PAGE = 400;
const DIFF_PAGE = 30_000;

/**
 * A path's real location even when it does not exist yet: the nearest existing ancestor resolved
 * through links (the workspace may sit behind one, e.g. a home directory that is a link) plus the rest.
 */
function realish(path: string): string {
  let head = path;
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return path;
    rest.unshift(basename(head));
    head = parent;
  }
  return join(realpathSync(head), ...rest);
}

/** The worktree a path is in (`space/path` when there are several) and the file's absolute path inside it. */
export function locateIn(worktrees: Tree[], path: string) {
  if (!worktrees.length) throw new HttpError(409, "工作区还在准备，稍后再试（brief 看状态）");
  let wt = worktrees[0];
  let rel = path.replace(/\\/g, "/").replace(/^\.?\//, "");
  if (worktrees.length > 1) {
    const hit = worktrees.find((w) => rel === w.space || rel.startsWith(`${w.space}/`));
    if (!hit) throw new HttpError(400, `几个仓库一起改时路径写成 仓库空间id/路径（${worktrees.map((w) => w.space).join("、")}）`);
    wt = hit;
    rel = rel.slice(wt.space.length + 1);
  }
  const dir = workDirOf(wt);
  if (isAbsolute(rel) || rel.split("/").includes("..")) throw new HttpError(400, "路径写成仓库里的相对路径");
  const abs = resolve(dir, rel || ".");
  const inside = relative(realpathSync(dir), realish(abs));
  if (inside.startsWith("..") || isAbsolute(inside)) throw new HttpError(400, "路径不在工作区里");
  if (/(^|\/)\.git(\/|$)/.test(rel)) throw new HttpError(400, "不能动 .git");
  return { wt, dir, rel, abs };
}

/** Files, a file's lines, or a pattern's matches. */
export function readTree(worktrees: Tree[], a: Read): string {
  const multi = worktrees.length > 1;
  switch (a.action) {
    case "list": {
      const { dir, rel } = locateIn(worktrees, a.path ?? (multi ? worktrees[0].space : ""));
      const files = git(dir, ["ls-files", "--cached", "--others", "--exclude-standard", "--", rel || "."]).stdout.split("\n").filter(Boolean);
      const from = a.from ?? 0;
      return files.length ? `${files.length} 个文件${files.length > from + 500 ? `（第 ${from + 1}–${from + 500} 个，from=${from + 500} 接着取）` : ""}：\n${files.slice(from, from + 500).join("\n")}` : "没有文件";
    }
    case "read": {
      if (!a.path) throw new HttpError(400, "read 要给 path");
      const { abs } = locateIn(worktrees, a.path);
      if (!existsSync(abs) || !statSync(abs).isFile()) throw new HttpError(404, `没有文件 ${a.path}`);
      const lines = readFileSync(abs, "utf8").split("\n");
      const from = Math.max(1, a.from ?? 1);
      const to = Math.min(lines.length, from + PAGE - 1);
      return `${a.path}（${lines.length} 行，第 ${from}–${to} 行${to < lines.length ? `，from=${to + 1} 接着读` : ""}）\n${lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join("\n")}`;
    }
    case "grep": {
      if (!a.pattern) throw new HttpError(400, "grep 要给 pattern");
      const out: string[] = [];
      for (const w of worktrees) {
        const { dir, rel } = a.path ? locateIn(worktrees, a.path) : { dir: workDirOf(w), rel: "" };
        if (a.path && dir !== workDirOf(w)) continue;
        const r = git(dir, ["grep", "-n", "-I", "--untracked", "-E", "-e", a.pattern, "--", rel || "."]);
        out.push(...r.stdout.split("\n").filter(Boolean).map((l) => (multi ? `${w.space}/${l}` : l)));
      }
      return out.length ? `${out.length} 处${out.length > 200 ? "（只列前 200 处，缩小 path 或 pattern）" : ""}：\n${out.slice(0, 200).map((l) => truncate(l, 300)).join("\n")}` : "没有找到";
    }
    default:
      throw new HttpError(400, "这里只能读：action 用 list、read、grep 或 git");
  }
}

/** A review session away from the checkout: reading it, and the change under review (`git=diff`, `git=log`). Nothing here writes. */
export async function readForReview(app: App, runId: string | null, a: Read): Promise<string> {
  const { codeRunOf } = await import("../review/context.ts");
  const { codeDiffView, worktreesOf } = await import("../code.ts");
  const run = await codeRunOf(app, runId);
  if (!run) throw new HttpError(400, "这次运行不是评审");
  const worktrees = await worktreesOf(app, String((run.input as { continueFrom?: string }).continueFrom ?? run.id));
  if (a.action !== "git") return readTree(worktrees, a);
  const multi = worktrees.length > 1;
  if (a.git === "log") return worktrees.map((w) => `${multi ? `## ${w.space}\n` : ""}${git(workDirOf(w), ["log", "--oneline", "-50", `${w.start ?? w.base}..HEAD`]).stdout.trim() || "（没有提交）"}`).join("\n\n");
  if (a.git !== "diff") throw new HttpError(400, "评审会话里 git 只能用 diff（这次的改动）和 log（这次的提交）");
  const at = a.path ? locateIn(worktrees, a.path) : null;
  const text = (await codeDiffView(app, run.id)).patches.filter((p) => !at || p.space === at.wt.space).map((p) => {
    // One file's part of the patch, or a folder's: the headers name the path on both sides.
    const patch = !at?.rel ? p.patch : p.patch.split(/^(?=diff --git )/m).filter((part) => { const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part); return !!m && [m[1], m[2]].some((f) => f === at.rel || f.startsWith(`${at.rel}/`)); }).join("");
    return patch && multi ? `## ${p.space}\n${patch}` : patch;
  }).filter(Boolean).join("\n");
  if (!text) return a.path ? `这次没有改到 ${a.path}` : "没有改动";
  const from = a.from ?? 0;
  return `${text.slice(from, from + DIFF_PAGE)}${text.length > from + DIFF_PAGE ? `\n…（共 ${text.length} 字，from=${from + DIFF_PAGE} 接着取）` : ""}`;
}
