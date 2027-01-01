import { existsSync } from "node:fs";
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
import { checkoutOf, gitDirOf, lastRound, listCheckpoints, workOwner, workPatches, workRootOf, WORKTREE } from "../tasks/code-tasks.ts";
import { tipRef } from "../tasks/store.ts";
import { roundsOf } from "../tasks/code-works.ts";
import { coverage, fileChanges, hostSkim, movedCode, rangeText, type FileChange, type Patch } from "./changes.ts";
import { carriedText, carryOver } from "./carry.ts";
import { collectEvidence, simplifyFindings, type Stretch } from "./evidence.ts";
import { tourMode } from "./mode.ts";
import { applyChange, changeNotes, notesOf, notesView, piecesOf, type NotesChange } from "./notes.ts";
import { answersOf, askTour } from "./questions.ts";
import { asksWithout, requestTrial, trialOf, trialsOf } from "./trial.ts";
import { draftOf, draftRanges, savedTour, saveDraft, saveMaterial, saveTour, type Material, type Saved } from "./store.ts";
import type { Tour } from "./format.ts";

/**
 * The code tour of a delegation or branch review (导读, docs/v2/loops/coding/code-tour.md): the
 * background first, then the change in the order it is easiest to follow, each piece of code with
 * what it does, why, and where that reason was said. Written on request by a role of its own once
 * the code has settled, from what the coder recorded as it went; kept beside the work's patches,
 * with the very change it explains, so the page stays readable after the branch has moved on.
 */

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
export async function theChange(app: App, rootId: string, worktrees: WorktreeRef[], userId: string): Promise<{ repos: Stretch[]; patches: Patch[] }> {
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

/** When one is written by itself, and what this work came to when that was looked at (auto.ts). */
function autoInfo(app: App, root: Run, last: Run) {
  const { minLines, minFiles } = app.config.agents.tour, seen = last.output.tourAuto as { lines?: number; files?: number } | undefined;
  return { minLines, minFiles, always: root.input.tour === "auto", lines: seen?.lines ?? null, files: seen?.files ?? null };
}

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

/** Who reads the tour: the repositories they may see (null: all) decide what of it exists for them. */
type Reader = { userId: string; spaces: string[] | null };
function visibleTour(app: App, rootId: string, { spaces }: Reader): Saved | null {
  const saved = savedTour(app, rootId);
  if (!saved || !spaces) return saved;
  const may = (r: { space: string }) => spaces.includes(r.space), { tour } = saved;
  return { patches: saved.patches.filter(may), tour: {
    ...tour, repos: tour.repos.filter(may), skim: tour.skim.filter(may), missed: tour.missed.filter(may),
    steps: tour.steps.map((s) => ({ ...s, segments: s.segments.filter(may) })).filter((s) => s.segments.length),
  } };
}
/** Whether the code went on after the tour was written. */
export async function goneOn(app: App, rootId: string, { tour }: Saved) {
  return (await seqMap(await worktreesOf(app, rootId), async (wt) => {
    const then = tour.repos.find((r) => r.space === wt.space);
    const dir = then && then.to !== WORKTREE ? await gitDirOf(app, wt) : null;
    const now = dir ? await endOf(app, rootId, wt, dir) : "";
    return !!now && now !== then!.to;
  })).some(Boolean);
}
/** The change with both its ends and where its new side is checked out, so an editor can open each file beside what it was. */
async function openable(app: App, rootId: string, { tour, patches }: Saved) {
  const trees = await worktreesOf(app, rootId);
  return seqMap(patches, async (p) => {
    const r = tour.repos.find((x) => x.space === p.space), wt = trees.find((w) => w.space === p.space), dir = r && wt ? await gitDirOf(app, wt) : null;
    return { ...p, from: r?.from, to: r?.to, at: dir ? checkoutOf(dir, wt!, r!.to) : undefined };
  });
}
const notesFor = async (app: App, rootId: string, saved: Saved, userId: string) => {
  const notes = notesOf(app, rootId, userId), answers = await answersOf(app, notes), view = notesView(saved, notes);
  const files = fileChanges(saved.patches), pieces = piecesOf(saved);
  return { ...view, pieces: view.pieces.map((p, i) => ({ ...p, trial: trialOf(files, pieces[i].seg) })), trials: await trialsOf(app, rootId, saved, pieces), questions: view.questions.map((q) => ({ ...q, answer: answers[q.id] })) };
};

/** The tour as the page shows it, with what this reader marked, asked and noted. */
export async function readTour(app: App, runId: string, reader: Reader) {
  const rootId = await workRootOf(app, runId);
  const root = await getRun(app, rootId);
  const last = await lastRound(app, rootId);
  const saved = visibleTour(app, rootId, reader);
  const going = await workingTour(app, rootId);
  const mode = await tourMode(app, root);
  return {
    mode, auto: mode === "auto" ? autoInfo(app, root, last) : null, why: await notNow(app, root, last), running: going ?? null,
    // Code said to be still under review: what it ends up as may differ.
    reviewing: roundStage(last) !== "ended", stale: !!saved && await goneOn(app, rootId, saved), branchReview: isBranchReview(root),
    tour: saved?.tour ?? null, patches: saved ? await openable(app, rootId, saved) : [], notes: saved && await notesFor(app, rootId, saved, reader.userId),
  };
}

async function readerNotes(app: App, runId: string, reader: Reader) {
  const rootId = await workRootOf(app, runId), saved = visibleTour(app, rootId, reader);
  if (!saved) throw new HttpError(404, "还没有代码导读");
  return { rootId, saved };
}
const notesChanged = async (app: App, rootId: string) => app.emit({ type: "changed", entity: "code-tour", id: rootId, spaceId: (await getRun(app, rootId)).spaceId ?? undefined });
export async function readNotes(app: App, runId: string, reader: Reader) {
  const { rootId, saved } = await readerNotes(app, runId, reader);
  return notesFor(app, rootId, saved, reader.userId);
}
/** Marks, questions and notes are the reader's own: no one else sees them, and their other windows follow. */
export async function changeTourNotes(app: App, runId: string, reader: Reader, change: NotesChange) {
  const { rootId, saved } = await readerNotes(app, runId, reader);
  changeNotes(app, rootId, reader.userId, (n) => applyChange(n, saved, change));
  await notesChanged(app, rootId);
  return notesFor(app, rootId, saved, reader.userId);
}
export async function questionTour(app: App, runId: string, reader: Reader, q: { text: string; key?: string }) {
  const { rootId, saved } = await readerNotes(app, runId, reader), piece = q.key ? piecesOf(saved).find((p) => p.key === q.key) : undefined;
  const root = await getRun(app, rootId), last = await lastRound(app, rootId), { userId } = reader;
  // Asked what happens without the code, it is tried as well, where this reader may and something can run.
  if (piece && asksWithout(q.text)) await requestTrial(app, { root, last, saved, piece, userId }).catch((e) => { if (!(e instanceof HttpError)) throw e; });
  await askTour(app, { root, last, saved, userId, ...q, stale: await goneOn(app, rootId, saved), trials: piece && (await trialsOf(app, rootId, saved, [piece])) });
  await notesChanged(app, rootId);
  return notesFor(app, rootId, saved, userId);
}
/** Try a piece of the change taken back, in a workspace of its own. */
export async function tryTour(app: App, runId: string, reader: Reader, q: { key: string; full?: boolean }) {
  const { rootId, saved } = await readerNotes(app, runId, reader), piece = piecesOf(saved).find((p) => p.key === q.key);
  if (!piece) throw new HttpError(409, "导读已经重写，这段代码不在里面了，刷新后再试");
  await requestTrial(app, { root: await getRun(app, rootId), last: await lastRound(app, rootId), saved, piece, full: q.full, userId: reader.userId });
  await notesChanged(app, rootId);
  return notesFor(app, rootId, saved, reader.userId);
}

const SHOWN_DIFF = 90_000;
function filesText(files: FileChange[], multi: boolean) {
  return files.map((f) => {
    const places = f.blocks.map((b) => (b.added.length ? rangeText({ space: f.space, file: "", start: b.newStart, end: b.newEnd }, false).slice(1) : `${b.newStart} 处删了 ${b.removed.length} 行`));
    const more = places.length > 40 ? ` 等 ${places.length} 处` : "";
    return `- ${rangeText({ space: f.space, file: f.path }, multi)}（+${f.add} -${f.rm}${f.status === "added" ? "，新文件" : f.status === "deleted" ? "，删掉" : f.oldPath ? `，从 ${f.oldPath} 移来` : ""}）${places.length ? `：${places.slice(0, 40).join("、")}${more}` : ""}`;
  }).join("\n");
}

/** Answers the reader kept with the old tour: said once already, so the new one should say them itself. */
async function keptAnswers(app: App, rootId: string, userId: string) {
  const notes = notesOf(app, rootId, userId), kept = notes.questions.filter((q) => q.kept).slice(-20);
  const answers = kept.length ? await answersOf(app, { ...notes, questions: kept }) : {};
  return kept.filter((q) => answers[q.id]?.state === "answered").map((q) => `- ${q.place ? `${q.place.file}：` : ""}${q.text}\n\n${truncate(answers[q.id].text, 1500).replace(/^/gm, "  ")}`);
}

async function tourTask(app: App, root: Run, rounds: Run[], m: Material, userId: string, carried: ReturnType<typeof carryOver>, note?: string) {
  const files = fileChanges(m.patches), moved = movedCode(files), multi = m.repos.length > 1;
  const aside = hostSkim(files);
  const findings = await simplifyFindings(app, rounds.map((r) => r.id)), kept = await keptAnswers(app, root.id, userId);
  const diff = m.patches.map((p) => `${multi ? `### ${p.space}\n\n` : ""}\`\`\`diff\n${p.patch}\n\`\`\``).join("\n\n");
  const how = m.repos.map((r) => `- ${r.space}：\`git diff ${r.from.slice(0, 12)}${r.to === WORKTREE ? "" : ` ${r.to.slice(0, 12)}`} -- <文件>\``).join("\n");
  return [
    `给「${root.title}」写代码导读。改动已经写完，你只读代码，写给没参与的人看。`,
    note ? `## 本人这次的要求\n\n${note}` : "",
    kept.length ? `## 读的人上次问过、留在讲解里的\n\n代码还在的，把答案写进那一段；这里的回答不是原话，不能当出处引用：\n\n${kept.join("\n")}` : "",
    carried ? carriedText(carried, m.patches, multi) : "",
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
    // Asked for with words of the reader's own, or for the very code it is about, it is written whole.
    const saved = run.input.note ? null : savedTour(app, rootId), before = saved && JSON.stringify(saved.patches) !== JSON.stringify(patches) ? saved : null;
    const notes = before && notesView(before, notesOf(app, rootId, userId));
    const carried = before && carryOver(before, patches, new Set(notes!.questions.flatMap((q) => (q.kept && q.key ? [q.key] : []))));
    const material: Material = { rootId, repos, patches, worktrees, evidence: await collectEvidence(app, root, rounds, repos), kept: carried?.kept };
    saveMaterial(app, run.id, material);
    if (carried) saveDraft(app, run.id, carried.draft);
    ctx.event("status", { text: `读 ${fileChanges(patches).length} 个文件的改动和 ${material.evidence.length} 条依据，${carried ? `沿用 ${carried.kept.length} 段没变的讲解，重写变了的` : "写代码导读"}` });
    const spaces = [...new Set([run.spaceId!, ...repos.map((r) => r.space), ...await seqFlatMap(rounds.slice(0, 1), (r) => (r.input.readSpaces ?? []) as string[])])];
    const res = await runRole(app, {
      role: "coding-tour",
      addTools: ["submit_tour"],
      spaceId: run.spaceId!,
      spaces,
      task: await tourTask(app, root, rounds, material, userId, carried, run.input.note as string | undefined),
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
    saveTour(app, rootId, { tour, patches });
    await setRunOutput(app, rootId, { tour: { runId: run.id, at: tour.at, steps: tour.steps.length } });
    await app.emit({ type: "changed", entity: "code-task", id: rootId });
    return { steps: tour.steps.length, lines: cover.total, covered: cover.covered };
  } finally {
    await snap?.release();
  }
}
