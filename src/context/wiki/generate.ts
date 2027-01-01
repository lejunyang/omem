import { seqMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { findSpace, relatedSpaces } from "../../core/spaces.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";
import { scopeFor } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { all, dbTurn, one, setKv } from "../../core/db.ts";
import { createRun } from "../../kernel/agent/run/runs.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import { listPages } from "./store.ts";
import { startGeneration } from "./verify.ts";
import type { PlannedPage } from "./outline/schema.ts";
import { editableOutline } from "./outline/sections.ts";
import { isNewWiki, requireNoOpenOutline } from "./outline/state.ts";
import { branchSelection } from "./planning/domains.ts";
import { previewKey } from "./planning/preview.ts";
import { captureOldEvidence, oldEvidenceForPage } from "./planning/old-evidence.ts";
import { planningBranchDetails } from "./planning/branches.ts";

/** Chat, HTTP and CLI enter the same planning/writing pipeline. */
export async function generateWiki(app: App, input: {
  spaceId: string;
  focus?: string;
  autoWrite?: boolean;
  /** 只选本空间材料树中需要继续调查的分支。 */
  branches?: string[];
  /** Automatic maintenance must still belong to the space owner at execution. */
  auto?: boolean;
  sourceSpaces?: string[];
  userId: string;
  parentId?: string | null;
  readable?: string[] | null;
  writable?: string[] | null;
  /** AI for the plan and every page (validated by the caller). */
  ai?: Execution;
  /** Existing pages to revise as the focus says: each goes straight to a writer, nothing is planned. */
  pages?: string[];
  correctionId?: string;
  /** 知识更新建议：这几条的内容写进 `pages` 那一页，由那次写作结算（outline/gate.ts）。 */
  distill?: string[];
  /** The covered paragraphs of these pages, by their marks: only they are written, from what they still stand on (context/erasure/rewrite.ts). */
  erased?: string[];
  /** 只改 `focus` 指出的几处，不重写整页（local-edit.ts）。 */
  edit?: boolean;
  /** Plan only from these originals, merging into existing pages where the topic fits. */
  sourceIds?: string[];
  /** 只按现有的页面整理一份目录提纲提议，不规划页面（outline/）。 */
  outline?: boolean;
  /** 目录提纲提议里打算写、样张之外的页：样张看过了才规划到它们。 */
  planned?: PlannedPage[];
  /** A correction sweep sends one report after its checked writes finish. */
  notify?: boolean;
}) {
  const { userId } = input;
  const allowed = await scopeFor(app, userId, input.readable ?? null);
  const checkRead = async (id: string) => {
    if (!await findSpace(app, id)) throw new HttpError(404, `没有空间 ${id}；用 list_spaces 查看`);
    if (allowed && !allowed.includes(id)) throw new HttpError(403, `本次任务不能访问空间 ${id}`);
    return id;
  };
  const spaceId = await checkRead(input.spaceId);
  if (!await can(app, userId, "wiki.write", spaceId) || (input.writable && !input.writable.includes(spaceId)) || (await findSpace(app, spaceId))!.kind === "worktree")
    throw new HttpError(403, `本次任务不能写入空间 ${spaceId} 的 Wiki`);
  // 共享库的默认调查不顺着旧关联进入个人材料或临时工作区。显式选定的来源仍逐一核权。
  const personal = (await findSpace(app, spaceId))?.kind === "personal";
  const sources = input.sourceSpaces ?? (await relatedSpaces(app, spaceId))
    .filter(r => r.kind !== "worktree" && (personal || r.kind !== "personal") && (!allowed || allowed.includes(r.space)))
    .map(r => r.space);
  const readSpaces = [...new Set([spaceId, ...await seqMap(sources, checkRead)])];
  const preview = input.autoWrite === false && !input.outline;
  if (preview && input.pages?.length) throw new HttpError(400, "只规划时不能指定直接写作的页面，请把关注的页面写在要求里");
  const selection = branchSelection.safeParse(input.branches ?? []);
  if (!selection.success) throw new HttpError(400, "请选择本空间当前可见的材料分支，一次最多 12 个");
  const branches = [...new Set(selection.data)];
  if (branches.length) {
    if (input.pages?.length || input.sourceIds?.length || input.planned?.length || input.outline)
      throw new HttpError(400, "分支调查不能和指定页面、指定原件或调整提纲一起使用");
    const visible = await planningBranchDetails(app, userId, spaceId, spaceId, branches);
    if (visible.size !== branches.length) throw new HttpError(409, "所选材料分支已变化，请重新选择");
  }
  // 已指定只读空间或原件的任务不附加旧依据。指纹只对原页生效，不改变检索范围。
  const prior = !input.sourceSpaces && !input.sourceIds?.length && !input.outline && !input.erased && !input.distill
    ? await captureOldEvidence(app, spaceId, allowed, input.pages, readSpaces) : undefined;
  const oldEvidence = prior && Object.keys(prior.pages).length ? prior : undefined;
  let focus = input.focus;
  if (input.sourceIds?.length) {
    if (input.pages?.length) throw new HttpError(400, "sourceIds 与 pages 不能同时使用");
    const ids = [...new Set(input.sourceIds)];
    const selected = await all<{ id: string; title: string }>(app.db,
      "select id, title from sources where space_id = ? and deleted_at is null and id in (select value from json_each(?))", spaceId, JSON.stringify(ids));
    if (selected.length !== ids.length || await seqSome(ids, async id => await sourceVisible(app, userId, id) !== true))
      throw new HttpError(404, "所选材料不在目标空间、已删除或不可读");
    focus = [focus, "只围绕以下材料规划要补写或新建的页面，先阅读材料；已有同题页面就补进去并引用，不要另起整套目录。", ...selected.map((s) => `- src:${s.id}「${s.title}」`)].filter(Boolean).join("\n");
  }
  if (input.pages?.length) {
    if (!input.focus?.trim()) throw new HttpError(400, "更新指定页面要在 focus 里写清改什么");
    const existing = new Map((await listPages(app, spaceId)).map((p) => [p.slug, p]));
    const missing = input.pages.filter((slug) => !existing.has(slug));
    if (missing.length) throw new HttpError(404, `空间 ${spaceId} 没有页面 ${missing.join("、")}；新页面走规划（不传 pages）`);
    const runs = await seqMap([...new Set(input.pages)], async (slug) => {
      const p = existing.get(slug)!;
      return createRun(app, {
        kind: "wiki-write", spaceId, title: `写作：${p.title}`, userId, parentId: input.parentId,
        input: { brief: { slug, title: p.title, kind: p.kind, question: p.summary || p.title, outline: "按本人的补充要求修改这一页，其余内容保留", entry_points: [] },
          instructions: input.focus, readSpaces, oldEvidence: oldEvidenceForPage(oldEvidence, slug), ai: input.ai, correctionId: input.correctionId,
          ...(input.edit && { edit: true }), ...(input.distill && { distill: input.distill, existed: true }), ...(input.erased && { erased: input.erased }) },
      });
    });
    // Reported together when the last of them ends (verify.ts).
    const generation = await startGeneration(app, { spaceId, userId, notify: input.notify, writes: runs.map((r) => ({ slug: (r.input as { brief: { slug: string } }).brief.slug, title: r.title.replace(/^写作：/, ""), runId: r.id })) });
    return Object.assign(runs[0], { writeRuns: runs.map((r) => r.id), generation: generation.id });
  }
  return dbTurn(async () => {
    const drafting = input.outline || (!preview && await isNewWiki(app, spaceId));
    const current = drafting ? editableOutline(app, spaceId) : undefined;
    if (current?.sections.length && !focus?.trim()) throw new HttpError(409, "这个空间已经有目录提纲了，请说说想怎么改");
    if (drafting) {
      await requireNoOpenOutline(app, spaceId);
      // 只拦主动重复起草。补写和其他规划可分批带入不同的材料，各自排队。
      if (input.outline && await one(app.db, "select 1 from runs where kind = 'wiki-plan' and space_id = ? and status in ('queued','running') limit 1", spaceId))
        throw new HttpError(409, "这个空间正在规划，请等本次规划结束后再起草");
    }
    const plan = await createRun(app, {
      kind: "wiki-plan", spaceId, title: current?.sections.length ? "调整目录提纲" : drafting ? "起草目录提纲" : "规划 Wiki 目录", userId, parentId: input.parentId,
      input: { focus, sourceIds: input.sourceIds, oldEvidence, ...(branches.length && { branches }), ...(preview && { preview: true }),
        ...(input.auto && { auto: true }), ...(current && { outline: true, outlineBase: current.base }),
        planned: input.planned, autoWrite: input.autoWrite ?? true, readSpaces, ai: input.ai },
    });
    if (preview) await setKv(app.db, previewKey(userId, spaceId), plan.id);
    return plan;
  });
}

/** Published checks and correction sweeps use the same checked writing handoff, and change only what was found. */
export async function sendPagesBack(app: App, input: { spaceId: string; pages: { slug: string; findings: import("./verify.ts").Finding[] }[]; focus: string; userId: string; parentId: string; readable?: string[] | null; notify?: boolean }) {
  const focus = [input.focus, ...input.pages.map((p) => `## ${p.slug}\n${p.findings.map((f) => `- [${f.kind}] “${f.quote}”：${f.problem}\n  依据：${f.basis}${f.fix ? `\n  建议：${f.fix}` : ""}`).join("\n")}`)].join("\n\n");
  return await generateWiki(app, { ...input, pages: input.pages.map((p) => p.slug), focus, edit: true }) as Awaited<ReturnType<typeof generateWiki>> & { writeRuns: string[]; generation: string };
}
