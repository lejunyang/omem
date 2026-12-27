/**
 * The source check at `finish_task` (docs/v2/loops/ui-design.md §8.1 “交任务时”): when a coding task changed
 * interface files (style sheets, components: `fileKind`) in a repository whose space has a design spec,
 * the host checks the lines the task changed before the task counts as done.
 *
 * - Open errors: the task is not done; the text goes back to the coder, who fixes and finishes again.
 * - Only warnings: done, the result goes onto the task as a note.
 * - Held up three times in a row: let through, the task marked “界面规范检查未过” for the review.
 * - A spec that does not read: not held up, the task says so.
 * - Setting `uidesign.lintOnFinish` off, or no spec on the spaces touched: nothing runs (no Git either).
 *
 * Every check run is kept (checks.ts, target `task:<work>:T<n>`), so an ignored finding stays ignored
 * on the next try and the review reads what was found.
 */
import { seqFilter } from "../../core/seq.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { moduleConfig } from "../../kernel/modules/config.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { config } from "./module/data.ts";
import { git } from "../../core/git.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../coding/branch/worktree-index.ts";
import { fileKind } from "./check/scan.ts";
import { all } from "../../core/db.ts";
import { carryStatus, checkFindings, checkText, getCheck, recordCheck, type CheckOutcome } from "./checks.ts";
import { lintWorkspaces, type LintRoot } from "./lint.ts";
import { hasSpaceSpec } from "./spec.ts";
import type { Finding } from "./types.ts";

/** Held up this many times in a row, the next finish goes through (and is marked for the review). */
export const FINISH_LINT_HOLDS = 3;
export const UNPASSED_MARK = "界面规范检查未过";

export type FinishLint =
  /** The task is not done: say `text` to the coder. */
  | { hold: true; text: string; check: string }
  /** Done; `note` goes onto the task (warnings, let through, spec unreadable), `reply` is added to the tool's answer. */
  | { hold: false; note: string | null; reply: string | null; check: string | null };

const NOTHING: FinishLint = { hold: false, note: null, reply: null, check: null };

export const finishTarget = (rootId: string, seq: number) => `task:${rootId}:T${seq}`;

/** The task's own commits in a worktree since its start (not the host's reverts), oldest first. */
function taskCommits(dir: string, from: string, seq: number): string[] {
  const log = git(dir, ["log", "--reverse", "--format=%H%x1f%B%x1e", `${from}..HEAD`]);
  if (!log.ok) return [];
  return log.stdout.split("\x1e").map((x) => x.trim()).filter(Boolean).flatMap((entry) => {
    const [sha, body = ""] = entry.split("\x1f");
    if (/^Omem-Revert:/im.test(body)) return [];
    const tasks = [...body.matchAll(/^Omem-Task:\s*(.+)$/gim)].flatMap((m) => [...m[1].matchAll(/[Tt]?(\d+)/g)].map((x) => Number(x[1])));
    return tasks.includes(seq) ? [sha] : [];
  });
}

/** Interface files the commits touched that are still there. */
function interfaceFiles(dir: string, shas: string[]): string[] {
  const files = new Set<string>();
  for (const sha of shas) {
    const r = git(dir, ["-c", "core.quotePath=false", "show", "--no-renames", "--name-only", "--format=", sha]);
    if (!r.ok) continue;
    for (const f of r.stdout.split("\n").map((x) => x.trim()).filter(Boolean)) if (fileKind(f) && existsSync(join(dir, f))) files.add(f);
  }
  return [...files];
}

/** How many times in a row this task was held up, counting back from its last check. */
async function holdsInARow(app: App, rootId: string, seq: number): Promise<number> {
  const rows = await all<{ outcome: CheckOutcome }>(app.db, "select outcome from uidesign_checks where work_id = ? and task_seq = ? and kind = 'source' order by created_at desc, id desc limit ?", rootId, seq, FINISH_LINT_HOLDS);
  let n = 0;
  for (const r of rows) {
    if (r.outcome !== "blocked") break;
    n++;
  }
  return n;
}

/**
 * Check a task being finished. `worktrees`: where its commits are (a helper's own, else the work's).
 * Throws only on programming errors; Git or the spec failing lets the task through with a note.
 */
export async function lintFinishedTask(app: App, opts: { rootId: string; runId: string; seq: number; worktrees: WorktreeRef[]; userId: string }): Promise<FinishLint> {
  if (!moduleEnabled("uidesign") || !moduleConfig(app, "uidesign", config.schema).lintOnFinish) return NOTHING;
  const { rootId, runId, seq } = opts;
  // Spaces without a spec cost nothing: no Git, no files read.
  const withSpec = await seqFilter(opts.worktrees, (w) => hasSpaceSpec(app, w.space));
  if (!withSpec.length) return NOTHING;
  const { workDirOf } = await import("../coding/branch/workspaces.ts");
  const roots: (LintRoot & { files: string[] })[] = [];
  for (const wt of withSpec) {
    const dir = workDirOf(wt);
    if (!existsSync(dir)) continue;
    const shas = taskCommits(dir, wt.syncHead ?? wt.start ?? wt.base, seq);
    if (!shas.length) continue;
    const files = interfaceFiles(dir, shas);
    if (!files.length) continue;
    roots.push({ dir, space: wt.space, base: `${shas[0]}^`, files });
  }
  if (!roots.length) return NOTHING;

  // One check over the task's repositories: in the delegation's own space when it is one of them.
  const workSpace = (await getRun(app, rootId)).spaceId;
  const space = roots.find((r) => r.space === workSpace)?.space ?? roots[0].space;
  const target = finishTarget(rootId, seq);
  const used = new Set<string>();
  const findings: Finding[] = [];
  const unreadable: string[] = [];
  let files = 0;
  let unmatched = 0;
  for (const r of roots) {
    let out: Awaited<ReturnType<typeof lintWorkspaces>>;
    try {
      out = await lintWorkspaces(app, [r], { paths: r.files });
    } catch (e) {
      unreadable.push(`${r.space}：${(e as Error).message}`);
      continue;
    }
    const one = out.roots[0];
    // Several specs for one repository (uidesign.specs): the check keeps every one it used, comma-joined.
    for (const n of (one?.spec ?? "").split(",").filter(Boolean)) used.add(n);
    unmatched += one?.unmatched ?? 0;
    if (one?.note === "spec-error") unreadable.push(out.text);
    else for (const g of one?.groups ?? []) if (g.error) unreadable.push(`${r.space}：规范 ${g.spec}：${g.error}`);
    if (!one?.result) continue;
    files += one.result.files;
    // Several repositories: their files say which one (as the lint text of one call over several would).
    for (const f of one.result.findings) findings.push(roots.length > 1 ? { ...f, file: `${r.space}/${f.file}`, id: f.id.replace(/^src:/, `src:${r.space}/`) } : f);
  }
  const by = opts.userId;
  const specs = [...used].join(",");
  const base = { spaceId: space, runId, workId: rootId, taskSeq: seq, kind: "source" as const, target, spec: specs || null, by };
  if (!findings.length && unreadable.length && !files) {
    const note = `设计规范读不了，这一项没有查界面规范：${unreadable.join("；")}`;
    const c = await recordCheck(app, { ...base, outcome: "unchecked", findings: [], summary: { files: 0, note } });
    return { hold: false, note, reply: note, check: c.id };
  }
  const carried = await carryStatus(app, space, target, "source", findings);
  const errors = carried.filter((f) => f.status === "open" && f.level === "error").length;
  const warns = carried.filter((f) => f.status === "open" && f.level !== "error").length;
  const spoken = [
    unreadable.length ? `另外有的规范读不了，没查：${unreadable.join("；")}` : "",
    unmatched ? `另有 ${unmatched} 个界面文件没有对应的设计规范，没查` : "",
  ].filter(Boolean).join("；") || undefined;
  const summary = { files, ...(spoken ? { note: spoken } : {}) };
  // The open findings of the kept check, as the coder reads them.
  const text = async (id: string) => checkText(await getCheck(app, id), await checkFindings(app, id, "open"));
  if (errors) {
    const before = await holdsInARow(app, rootId, seq);
    if (before < FINISH_LINT_HOLDS) {
      const c = await recordCheck(app, { ...base, outcome: "blocked", findings: carried, summary });
      return {
        hold: true, check: c.id,
        text: `界面规范检查没过（这一项第 ${before + 1} 次）：这一项还没算完成。按每行的建议改（换成规范里的 token 或组件），提交后再 finish_task。确实要保留的写进 summary 说明理由；连续 ${FINISH_LINT_HOLDS} 次没过后会放行，交给评审看。\n\n${await text(c.id)}`,
      };
    }
    const c = await recordCheck(app, { ...base, outcome: "released", findings: carried, summary });
    const note = `${UNPASSED_MARK}：连续 ${FINISH_LINT_HOLDS} 次有错误后放行，留给评审（检查 ${c.id}）。\n${await text(c.id)}`;
    return { hold: false, check: c.id, note, reply: `${UNPASSED_MARK}，连续 ${FINISH_LINT_HOLDS} 次后已放行，评审会看（检查 ${c.id}）` };
  }
  const c = await recordCheck(app, { ...base, outcome: warns ? "warned" : "clean", findings: carried, summary });
  if (!warns) return { hold: false, check: c.id, note: spoken ?? null, reply: spoken ?? null };
  return { hold: false, check: c.id, note: `界面规范检查只有提醒（检查 ${c.id}）：\n${await text(c.id)}${spoken ? `\n${spoken}` : ""}`, reply: `界面规范检查有 ${warns} 条提醒，已附在这一项上（检查 ${c.id}）` };
}

