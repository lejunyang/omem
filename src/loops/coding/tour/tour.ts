import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { createRun, getRun, runUser, setRunOutput, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { isBranchReview, worktreesOf } from "../code.ts";
import { requireCodeUser } from "../review-decisions.ts";
import { snapshot } from "../branch/code-overlap.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { reviewWorkspace } from "../branch/workspaces.ts";
import { changeBase } from "../branch/code-branch.ts";
import { roundStage } from "../code-steer.ts";
import { gitDirOf, lastRound, listCheckpoints, workOwner, workPatches, workRootOf, WORKTREE } from "../tasks/code-tasks.ts";
import { tipRef } from "../tasks/store.ts";
import { roundsOf } from "../tasks/code-works.ts";
import { coverage, fileChanges, hostSkim, movedCode, rangeText, type FileChange, type Patch, type Range } from "./changes.ts";
import { collectEvidence, simplifyFindings, type Evidence, type Stretch } from "./evidence.ts";
import { tourMode } from "./mode.ts";
import type { Draft, Tour } from "./format.ts";

/**
 * The code tour of a delegation or branch review (导读, docs/v2/loops/coding/code-tour.md): the
 * background first, then the change in the order it is easiest to follow, each piece of code with
 * what it does, why, and where that reason was said. Written on request by a role of its own once
 * the code has settled, from what the coder recorded as it went; kept beside the work's patches,
 * with the very change it explains, so the page stays readable after the branch has moved on.
 */

const tourDir = (app: App, runId: string) => join(app.runsDir, runId, "tour");
const read = <T,>(file: string): T | null => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : null);
function write(dir: string, name: string, value: unknown) {
  mkdirSync(dir, { recursive: true });
  // Replaced in one step: a page reading it meanwhile gets the whole old one.
  const file = join(dir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

/** What one generation reads, taken once at its start: every submission is checked against the same change. */
export type Material = { rootId: string; repos: Stretch[]; patches: Patch[]; evidence: Evidence[]; worktrees: WorktreeRef[] };
export const materialOf = (app: App, runId: string) => read<Material>(join(tourDir(app, runId), "material.json"));
export const draftOf = (app: App, runId: string) => read<Draft>(join(tourDir(app, runId), "draft.json"));
export const saveDraft = (app: App, runId: string, draft: Draft) => write(tourDir(app, runId), "draft.json", draft);
type Saved = { tour: Tour; patches: Patch[] };
const savedTour = (app: App, rootId: string) => read<Saved>(join(tourDir(app, rootId), "tour.json"));

/** The commit a repository's part of the work ends at once its workspace is given back: the branch may have gone on with other work. */
async function endOf(app: App, rootId: string, wt: WorktreeRef, dir: string): Promise<string> {
  if (wt.tip) return wt.tip;
  if (!existsSync(wt.path)) {
    const head = (await listCheckpoints(app, rootId)).at(-1)?.heads[wt.space];
    if (head) return head;
  }
  return git(dir, ["rev-parse", "--verify", "--quiet", `${tipRef(wt)}^{commit}`]).stdout.trim();
}

/** Everything the work changed as it stands now, also after its workspace was given back. */
async function theChange(app: App, rootId: string, worktrees: WorktreeRef[], userId: string): Promise<{ repos: Stretch[]; patches: Patch[] }> {
  const repos: Stretch[] = [], patches: Patch[] = [];
  for (const wt of worktrees) {
    const dir = await gitDirOf(app, wt);
    if (!dir) continue;
    if (wt.tip || existsSync(wt.path)) {
      const [p] = await workPatches(app, rootId, [wt], { work: true, userId });
      if (!p) continue;
      repos.push({ space: wt.space, dir, from: p.from!, to: p.to! });
      patches.push({ space: p.space, patch: p.patch });
      continue;
    }
    const to = await endOf(app, rootId, wt, dir);
    if (!to) continue;
    const from = changeBase(dir, wt, to);
    const patch = git(dir, ["diff", "--no-color", from, to]).stdout;
    if (!patch.trim()) continue;
    repos.push({ space: wt.space, dir, from, to });
    patches.push({ space: wt.space, patch });
  }
  return { repos, patches };
}

const workingTour = (app: App, rootId: string) =>
  one<{ id: string; status: string }>(app.db, "select id, status from runs where parent_id = ? and kind = 'coding-tour' and status in ('queued', 'running') limit 1", rootId);

/** Why no tour can be written now, or null. */
async function notNow(app: App, root: Run, last: Run): Promise<string | null> {
  if (await tourMode(app, root) === "off") return "代码导读关着：在空间设置或“推进工作”里打开";
  const stage = roundStage(last);
  if (stage === "queued" || (stage === "coding" && !isBranchReview(root))) return "还在编码，写完再生成导读";
  if (!(await worktreesOf(app, root.id)).length) return "代码还没准备好";
  return null;
}

/** Queue writing the tour; asked again while one is being written, that one is returned. */
export async function requestTour(app: App, runId: string, opts: { userId: string; note?: string }) {
  const rootId = await workRootOf(app, runId);
  const root = await getRun(app, rootId);
  if (root.kind !== "code") throw new HttpError(400, "只有编码交办和分支评审有代码导读");
  const last = await lastRound(app, rootId);
  const going = await workingTour(app, rootId);
  if (going) return getRun(app, going.id);
  const why = await notNow(app, root, last);
  if (why) throw new HttpError(409, why);
  return createRun(app, {
    kind: "coding-tour", spaceId: last.spaceId, parentId: rootId, lane: `coding-tour:${rootId}`,
    title: `代码导读：${truncate(root.title, 60)}`,
    input: { codeRunId: last.id, note: opts.note?.trim() || undefined },
    userId: await workOwner(app, rootId, opts.userId),
  });
}

/** The tour as the page shows it. `spaces`: the repositories the reader may see (null: all). */
export async function readTour(app: App, runId: string, spaces: string[] | null) {
  const rootId = await workRootOf(app, runId);
  const root = await getRun(app, rootId);
  const last = await lastRound(app, rootId);
  const may = (r: { space: string }) => !spaces || spaces.includes(r.space);
  const saved = savedTour(app, rootId);
  const tour = saved && {
    ...saved.tour,
    repos: saved.tour.repos.filter(may),
    steps: saved.tour.steps.map((s) => ({ ...s, segments: s.segments.filter(may) })).filter((s) => s.segments.length),
    skim: saved.tour.skim.filter(may),
    missed: saved.tour.missed.filter(may),
  };
  const stale = !!saved && (await seqMap((await worktreesOf(app, rootId)).filter(may), async (wt) => {
    const then = saved.tour.repos.find((r) => r.space === wt.space);
    const dir = then && then.to !== WORKTREE ? await gitDirOf(app, wt) : null;
    const now = dir ? await endOf(app, rootId, wt, dir) : "";
    return !!now && now !== then!.to;
  })).some(Boolean);
  const going = await workingTour(app, rootId);
  return {
    mode: await tourMode(app, root), why: await notNow(app, root, last), running: going ?? null,
    // Code said to be still under review: what it ends up as may differ.
    reviewing: roundStage(last) !== "ended", stale,
    tour, patches: saved?.patches.filter(may) ?? [],
  };
}

const SHOWN_DIFF = 90_000;
function filesText(files: FileChange[], multi: boolean) {
  return files.map((f) => {
    const places = f.blocks.map((b) => (b.added.length ? rangeText({ space: f.space, file: "", start: b.newStart, end: b.newEnd }, false).slice(1) : `${b.newStart} 处删了 ${b.removed.length} 行`));
    const more = places.length > 40 ? ` 等 ${places.length} 处` : "";
    return `- ${rangeText({ space: f.space, file: f.path }, multi)}（+${f.add} -${f.rm}${f.status === "added" ? "，新文件" : f.status === "deleted" ? "，删掉" : f.oldPath ? `，从 ${f.oldPath} 移来` : ""}）${places.length ? `：${places.slice(0, 40).join("、")}${more}` : ""}`;
  }).join("\n");
}

async function tourTask(app: App, root: Run, rounds: Run[], m: Material, note?: string) {
  const files = fileChanges(m.patches), moved = movedCode(files), multi = m.repos.length > 1;
  const aside = hostSkim(files);
  const findings = await simplifyFindings(app, rounds.map((r) => r.id));
  const diff = m.patches.map((p) => `${multi ? `### ${p.space}\n\n` : ""}\`\`\`diff\n${p.patch}\n\`\`\``).join("\n\n");
  const how = m.repos.map((r) => `- ${r.space}：\`git diff ${r.from.slice(0, 12)}${r.to === WORKTREE ? "" : ` ${r.to.slice(0, 12)}`} -- <文件>\``).join("\n");
  return [
    `给「${root.title}」写代码导读。改动已经写完，你只读代码，写给没参与的人看。`,
    note ? `## 本人这次的要求\n\n${note}` : "",
    `## 依据\n\n原因只能引用这里的编号、\`src:\` 材料或仓库文件里的注释、文档和测试。引文逐字核对。\n\n${m.evidence.map((e) => `### ${e.id} ${e.label}${e.by === "self" ? "（编码 Agent 自己写的）" : ""}\n\n${truncate(e.text, 6000)}`).join("\n\n")}`,
    `## 改动的文件\n\n冒号后是改动后的行号。每一行都要讲到，或者放进可以略读。\n\n${filesText(files.filter((f) => !aside.some((a) => a.space === f.space && a.file === f.path)), multi)}`,
    aside.length ? `## 宿主已经放进可以略读的文件\n\n生成的、只挪了位置的、没有文字的，不用再写：\n\n${aside.map((a) => `- ${rangeText(a, multi)}`).join("\n")}` : "",
    moved.length ? `## 原样搬动的代码\n\n宿主逐行比过，可以放进可以略读（reason 写 moved）：\n\n${moved.slice(0, 60).map((x) => `- ${rangeText(x.to, multi)} 来自 ${rangeText(x.from, multi)}`).join("\n")}` : "",
    findings.length ? `## 精简评审找到的\n\n对得上的写进那一段的 shape：\n\n${findings.map((f) => `- ${f.file_path ?? "整体"}${f.line ? `:${f.line}` : ""} ${f.title}${f.suggestion ? `：${truncate(f.suggestion, 300)}` : ""}`).join("\n")}` : "",
    `## diff\n\n${diff.length > SHOWN_DIFF ? `太长，只放了开头。其余的在工作目录里自己看：\n\n${how}\n\n` : ""}${truncate(diff, SHOWN_DIFF)}`,
  ].filter(Boolean).join("\n\n");
}

/** The run kind `coding-tour`. */
export async function runTour(ctx: RunContext) {
  const { app, run } = ctx;
  const rootId = run.parentId!;
  const root = await getRun(app, rootId);
  const last = await getRun(app, String(run.input.codeRunId));
  const userId = await runUser(app, run.id);
  await requireCodeUser(app, last, userId);
  const why = await notNow(app, root, last);
  if (why) throw new HttpError(409, why);
  const reviewing = roundStage(last) !== "ended";
  const all = await worktreesOf(app, rootId);
  const { repos, patches } = await theChange(app, rootId, all, userId);
  if (!patches.length) throw new HttpError(409, "没有找到这次交办的改动：分支可能已经删除，或者还没有提交");
  const worktrees = all.filter((w) => repos.some((r) => r.space === w.space));
  // Read from a checkout of its own, so neither the next round nor giving the workspace back gets in
  // the way; code not committed yet is only in the workspace.
  const loose = repos.some((r) => r.to === WORKTREE);
  const snap = loose ? null : await snapshot(worktrees.map((w) => ({ ...w, path: repos.find((r) => r.space === w.space)!.dir, slot: undefined })),
    join(app.runsDir, run.id, "snap"), Object.fromEntries(repos.map((r) => [r.space, r.to])));
  try {
    const rounds = await seqMap(await roundsOf(app, [rootId]), (r) => getRun(app, r.id));
    const material: Material = { rootId, repos, patches, worktrees, evidence: await collectEvidence(app, root, rounds, repos) };
    write(tourDir(app, run.id), "material.json", material);
    ctx.event("status", { text: `读 ${fileChanges(patches).length} 个文件的改动和 ${material.evidence.length} 条依据，写代码导读` });
    const spaces = [...new Set([run.spaceId!, ...repos.map((r) => r.space), ...await seqFlatMap(rounds.slice(0, 1), (r) => (r.input.readSpaces ?? []) as string[])])];
    const res = await runRole(app, {
      role: "coding-tour",
      addTools: ["submit_tour"],
      spaceId: run.spaceId!,
      spaces,
      task: await tourTask(app, root, rounds, material, run.input.note as string | undefined),
      runId: run.id,
      ...reviewWorkspace(app, rootId, snap ? worktrees.map((w) => ({ ...w, path: snap.dirs[w.space], slot: undefined })) : worktrees, snap?.cwd),
      signal: ctx.signal,
      onEvent: (e) => ctx.event(e.type, e),
      userId,
    });
    ctx.signal.throwIfAborted();
    const draft = draftOf(app, run.id);
    if (!draft?.background || !draft.steps.length) throw new Error("导读没有写完：缺少背景或步骤，可以再生成一次");
    const files = fileChanges(patches), cover = coverage(files, draftRanges(draft, files), movedCode(files));
    const tour: Tour = {
      runId: run.id, codeRunId: last.id, round: Number(last.input.round ?? 1), at: new Date().toISOString(), early: reviewing, ai: res.ai,
      repos: repos.map(({ space, from, to }) => ({ space, from, to })),
      background: draft.background, steps: draft.steps,
      skim: [...draft.skim, ...hostSkim(files).filter((h) => !draft.skim.some((s) => s.space === h.space && s.file === h.file && s.start === undefined)).map((h) => ({ ...h, by: "host" as const }))],
      missed: cover.missing, lines: cover.total, covered: cover.covered,
    };
    write(tourDir(app, rootId), "tour.json", { tour, patches } satisfies Saved);
    await setRunOutput(app, rootId, { tour: { runId: run.id, at: tour.at, steps: tour.steps.length } });
    await app.emit({ type: "changed", entity: "code-task", id: rootId });
    return { steps: tour.steps.length, lines: cover.total, covered: cover.covered };
  } finally {
    await snap?.release();
  }
}

/** Everything a draft accounts for, with what the host set aside. */
export const draftRanges = (draft: Draft, files: FileChange[]): Range[] => [...draft.steps.flatMap((s) => s.segments), ...draft.skim, ...hostSkim(files)];
