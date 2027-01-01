import { seqFilter, seqMap } from "../../../core/seq.ts";
import { prepareWikiReading, sourceMap, wikiWriter } from "../reader.ts";
import { runReadScope } from "../../../kernel/identity/run-subjects.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { kindBrief } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { getSpace, relatedIds, updateSpace } from "../../../core/spaces.ts";
import { json, now } from "../../../core/util.ts";
import { syncDirectorySpace } from "../../sources/import.ts";
import { folderOverview, listPages, organizeNeeds, pageExists, staleDetailFor, syncWiki } from "../store.ts";
import { citeChanges, citeChangesText } from "../../sources/links/cite-anchors.ts";
import { createRun, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { agent, quietOf } from "../../../kernel/agent/jobs/role.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { syncLintPages } from "../upkeep.ts";
import { draftOutlineTask, OUTLINE_TOOLS, plannerAI, planSections, samplePages, skippedText } from "../outline/planning.ts";
import type { PlannedPage, Skipped } from "../outline/schema.ts";
import { editableOutline, listSections } from "../outline/sections.ts";
import { inspectOrganization } from "../organize/inspect.ts";
import { organizeByOutline } from "../organize/execute.ts";
import { isNewWiki, needsSamples } from "../outline/state.ts";
import { investigation } from "../planning/domains.ts";
import { oldEvidenceForPage, type OldEvidence } from "../planning/old-evidence.ts";
import { beginPreview, finishPreview, PREVIEW_DENY, PREVIEW_TOOLS } from "../planning/preview.ts";

// --------------------------------------------------------------------- wiki

export async function planWiki(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  const input = ctx.run.input as { focus?: string; autoWrite?: boolean; readSpaces?: string[]; sourceIds?: string[]; outline?: boolean; outlineBase?: string; planned?: PlannedPage[]; branches?: string[]; oldEvidence?: OldEvidence };
  const { autoWrite = true, readSpaces, planned } = input;
  const preview = !autoWrite && !input.outline;
  // 新空间，或者人要求整理出提纲：这次只交一份目录提纲的提议（outline/proposal.ts），不规划页面。
  const isNew = await isNewWiki(ctx.app, spaceId), drafting = (!preview && isNew) || input.outline === true;
  // 有提纲、还没有页面的空间（套用了现成模板）：这次每个栏目只写一页样张，问过人再写其余的（outline/samples.ts）。
  const current = drafting ? editableOutline(ctx.app, spaceId, input.outlineBase).sections : [];
  const sampling = !drafting && await needsSamples(ctx.app, spaceId);
  // 提纲和样张说的是整个空间：补写几份重点文档时遇到还没有页面的空间，也看全部材料，不照只说那几份的要求。
  const { focus, sourceIds } = (drafting || sampling) && input.sourceIds?.length ? {} : input;
  const { userId, readSpaces: sources, indexes } = await prepareWikiReading(ctx, readSpaces ?? [spaceId], sourceIds);
  const before = preview ? await beginPreview(ctx.app, spaceId, isNew, sampling) : undefined;
  const existing = await listPages(ctx.app, spaceId, userId);
  const related = (await runReadScope(ctx.app, ctx.run.id, await relatedIds(ctx.app, spaceId))).filter(id => sources.includes(id));
  const relatedPages = (await seqMap(related, async (id) => {
      if (!await can(ctx.app, userId, "wiki.view", id)) return "";
      const pages = (await listPages(ctx.app, id, userId)).filter((p) => p.slug !== "index");
      return pages.length ? `空间 ${id}（${pages.length} 页）：\n${pages.length > 60 ? `${folderOverview(pages)}\n用 list_pages(space="${id}", folder=…) 看具体页面` : pages.map((p) => `- ${id}:${p.slug}「${p.title}」`).join("\n")}` : "";
    }))
    .filter(Boolean);
  // Chats the plan may draw on: their profiles and what 整理 found in them, with the lines cited, so the
  // planner reads those lines rather than whole chats (sources/chat-brief.ts).
  const brief = await import("../../sources/intake/chat-brief.ts");
  const reader = { userId, scope: sources };
  const chats = sourceIds?.length ? { ids: sourceIds, without: 0 } : await brief.organizedChats(ctx.app, reader.scope);
  const chatBlock = [
    await brief.chatBrief(ctx.app, chats.ids, reader),
    chats.without ? `另有 ${chats.without} 个聊天材料还没有整理结果：按目录概况和 search 找，要用时读材料。` : "",
  ].filter(Boolean).join("\n\n");
  const r = await agent(
    ctx,
    "wiki-planner",
    spaceId,
    [
      preview ? "本次只调查并交 submit_plan。保留首页和正文，不改材料、不移动页面、不执行写作。页面选中后才另行写作。" : "",
      ...(drafting ? [draftOutlineTask(isNew, focus, current)] : [
        kindBrief(spaceId),
        focus ? `本人的要求：${focus}` : "为这个空间规划完整的 Wiki。",
        await planSections(ctx.app, spaceId, planned, sampling),
      ]),
      indexes.synced.length ? `规划前已同步这些代码空间的索引：${indexes.synced.join("、")}。` : "",
      indexes.notes.join("\n"),
      relatedPages.length ? `相关空间已有的页面（同一主题已经写过的，计划里写明链接过去还是在本空间写）：\n${relatedPages.join("\n\n")}` : "",
      existing.length
        ? `已有页面（${existing.length} 页，路径里的 / 是目录）：\n${existing.length > 80 ? `${folderOverview(existing)}\n页面太多没有逐个列出：用 list_pages(folder=…) 看某个目录里的页面。` : existing.map((p) => `- ${p.slug}「${p.title}」`).join("\n")}`
        : "目前还没有页面。",
      !sourceIds?.length && !planned?.length && !current.length ? await investigation(ctx.app, userId, spaceId, sources, input.branches, drafting) : "",
      ...(sourceIds?.length ? [] : await seqMap(sources, async id => `材料空间 ${id}：\n${await sourceMap(ctx.app, userId, id, 120, spaceId)}`)),
      chatBlock,
    ].filter(Boolean).join("\n\n"),
    [spaceId],
    sources,
    drafting ? OUTLINE_TOOLS.denyTools : preview ? PREVIEW_DENY : undefined,
    { ...(drafting && { addTools: OUTLINE_TOOLS.addTools }), ...(preview && { investigationTools: PREVIEW_TOOLS, noExtraMcp: true }), ...await plannerAI(ctx.app, ctx.run, userId) },
  );
  const plan = ((await one<{ output: string }>(ctx.app.db, "select output from runs where id = ?", ctx.run.id))?.output ?? "{}");
  const { plan: submitted, skipped, outline } = json<{ plan?: PageBrief[]; skipped?: Skipped[]; outline?: string }>(plan, {});
  if (drafting) {
    if (!outline) throw new Error("规划没有提交目录提纲（submit_outline）");
    return { summary: r.text.trim(), pages: 0, ...(indexes.synced.length ? { synced: indexes.synced } : {}) };
  }
  // An empty plan is an answer too (the pages there are enough, or it only moved some); no plan at all is not.
  // Asked to touch up a page or two, the planner does it itself and has nothing to plan: its writes are the result.
  const wrote = !submitted && !!await one(ctx.app.db, "select 1 from run_events where run_id = ? and type = 'tool-write' and json_extract(data, '$.name') in ('write_page', 'move_page') limit 1", ctx.run.id);
  if (!submitted && (!wrote || preview)) throw new Error("规划没有提交页面计划（submit_plan）");
  const pages = (submitted ?? []) as PageBrief[];
  if (before) await finishPreview(ctx.app, ctx.run.id, spaceId, before, pages);
  if (autoWrite && pages.length) {
    await wikiWriter(ctx);
    // Pages are written with the AI the plan was given, if any; the generation is settled and reported when the last one ends (wiki/verify.ts).
    const existingWrites = (await seqFilter(await all<{ id: string; input: string }>(ctx.app.db, "select id,input from runs where parent_id = ? and kind = 'wiki-write' limit 1000", ctx.run.id), async r => await runUser(ctx.app, r.id) === userId))
      .map(r => ({ id: r.id, slug: json<{ brief?: PageBrief }>(r.input, {}).brief?.slug }));
    // 人自己说了要写什么的不判；其余新写的页在核对之前先判该不该单独成页（outline/gate.ts）。
    const named = !!focus && ctx.run.input.auto !== true && !sourceIds?.length;
    await writePlanned(ctx.app, { spaceId, userId, pages, sampling, focus, auto: ctx.run.input.auto === true, gate: !named, readSpaces: sources, oldEvidence: input.oldEvidence, ai: ctx.run.input.ai as Execution | undefined, plan: ctx.run.id, notes: indexes.notes, already: existingWrites });
  }
  return { summary: [r.text.trim(), skippedText(skipped)].filter(Boolean).join("\n\n"), pages: pages.length, ...(indexes.synced.length ? { synced: indexes.synced } : {}) };
}

/** A plan's pages, a writing run each, as one generation: settled and reported when the last one ends (wiki/verify.ts). `plan`: the run that planned them; `already`: its writes from before a restart. */
export async function writePlanned(app: App, o: { spaceId: string; userId: string; pages: PageBrief[]; sampling?: boolean; focus?: string; auto?: boolean; gate: boolean; readSpaces: string[]; ai?: Execution; plan?: string; notes?: string[]; already?: { id: string; slug?: string }[]; oldEvidence?: OldEvidence; selection?: { scope: string[] | null } }) {
  const { spaceId, userId, sampling, plan } = o;
  const writes = await seqMap(sampling ? samplePages(o.pages) : o.pages, async (page) => ({ slug: page.slug, title: page.title, runId: o.already?.find(w => w.slug === page.slug)?.id ?? (await createRun(app, {
    kind: "wiki-write", spaceId, title: `${sampling ? "样张" : "写作"}：${page.title}`,
    input: { brief: page, ...(sampling ? { sample: true } : o.gate && { gate: true }), instructions: o.focus, ...(o.auto && { auto: true }),
      readSpaces: o.readSpaces, oldEvidence: oldEvidenceForPage(o.oldEvidence, page.slug), ai: o.ai, generation: o.selection ? undefined : plan, ...(o.selection?.scope && { spaces: o.selection.scope }) },
    parentId: plan, userId })).id }));
  const { startGeneration } = await import("../verify.ts");
  return startGeneration(app, { id: o.selection ? undefined : plan, spaceId, userId, planRunId: plan, notes: o.notes, ...(sampling && { samples: { plan: plan! } }), writes });
}

export type PageBrief = { slug: string; title: string; kind: string; question: string; outline: string; entry_points: string[]; section?: string; who?: string; asks?: string[]; domain?: string; overlap?: { pages: string[]; decision: string; reason: string } };

// The writer writes, the wiki-checker role checks before the page is saved, the writer revises (wiki/verify.ts).
export async function writeWiki(ctx: RunContext) {
  return (await import("../verify.ts")).writeAndVerify(ctx);
}

/**
 * Pages whose cited originals changed since they were written (wiki/store.ts staleDetailFor: the cited passage,
 * not just the file). A share entry's citation counts for a writer who reads it through the entry, named by the entry.
 */
export async function stalePages(app: App, spaceId: string, userId: string) {
  return (await seqMap(await staleDetailFor(app, spaceId, userId), async p => ({ page_id: `${spaceId}/${p.slug}`,
    uris: (await seqFilter(p.sources, async s => (s.entry ? s.entry === "active" : await sourceVisible(app, userId, s.id) === true))).map(s => (s.entry ? `src:${s.id}` : s.uri)).join(",") }))).filter(p => p.uris);
}

/** What a wiki-lint run is told about one stale page: its changed sources and, for each cited passage that changed, what it was and what is there now. */
export async function staleBrief(app: App, pageId: string, uris: string, userId: string) {
  const changes = await seqFilter(await citeChanges(app, `page:${pageId}`), async c => await sourceVisible(app, userId, c.sourceId) === true);
  const head = `- ${pageId.split("/").slice(1).join("/")}：${uris}`;
  return changes.length ? `${head}\n  变了的引用（行号是页面里写的；核对后说法仍成立用 confirm_page，不成立就改写）：\n${citeChangesText(changes, "  ")}` : head;
}

export async function lintWiki(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!, userId = await wikiWriter(ctx);
  await syncWiki(ctx.app, spaceId);
  // An automatic check names the pages it chose (a batch); a manual one looks at all of them.
  const { pages, recheck: requested } = ctx.run.input as { pages?: string[]; recheck?: { page: string; note: string }[] };
  // Periodic upkeep and nightly replay can request a check independently of source changes.
  const recheck = (requested ?? []).filter((p) => pageExists(ctx.app, spaceId, p.page));
  const selected = pages || requested ? new Set([...(pages ?? []), ...recheck.map(p => p.page)]) : null;
  const stale = (await stalePages(ctx.app, spaceId, userId)).filter(s => !selected || selected.has(s.page_id.slice(spaceId.length + 1)));
  if (!stale.length && !recheck.length) return { quiet: true, summary: "没有受影响的页面" };
  const task = [
    stale.length ? `受影响的页面与变化的材料：\n${(await seqMap(stale, (s) => staleBrief(ctx.app, s.page_id, s.uris, userId))).join("\n")}` : "",
    recheck.length ? `需复查的页面：对照它引用的材料和最近的材料逐段核对，过时的改掉或标出：\n${recheck.map((p) => `- ${p.page}：${p.note}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  const r = await agent(ctx, "wiki-linter", spaceId, task);
  return { ...await quietOf(ctx, r.text), pages: new Set([...stale.map(s => s.page_id.slice(spaceId.length + 1)), ...recheck.map(p => p.page)]).size };
}

/** Pages one folder pass looks at (the rest of a crowded folder goes to the next pass). */
const ORGANIZE_PAGES = 150;
const ORGANIZE_ROUNDS = 12;

/** The role sorts loose pages, crowded folders and unclear names. Continue while a pass makes progress. */
export async function organizeWiki(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  const userId = await wikiWriter(ctx);
  const input = ctx.run.input as { round?: number };
  await syncWiki(ctx.app, spaceId);
  const scan = await inspectOrganization(ctx.app, spaceId);
  if (scan.sections.length || ctx.run.input.pass || ctx.run.output.directoryBatch)
    return organizeByOutline(ctx, userId, scan);
  if (ctx.run.input.base && ctx.run.input.base !== scan.base) throw new Error("页面已有变化，请重新查看目录");
  const before = scan.heads;
  const needs = organizeNeeds(before);
  if (!ctx.run.input.focus && !needs.loose.length && !needs.crowded.length && !needs.unnamed.length) return { quiet: true, moved: 0, summary: "目录已经整齐" };
  const titles = new Map(before.map((p) => [p.slug, p.title]));
  const line = (slug: string) => `- ${slug}「${titles.get(slug)}」`;
  const task = [
    `这个空间的 Wiki 现有目录：\n${folderOverview(before)}`,
    ctx.run.input.focus ? `发起人的整理要求：${ctx.run.input.focus}` : "",
    needs.loose.length ? `顶层有 ${needs.loose.length} 页没放进目录（index 不算）：\n${needs.loose.slice(0, 80).map(line).join("\n")}${needs.loose.length > 80 ? `\n…另有 ${needs.loose.length - 80} 页` : ""}` : "",
    needs.crowded.length
      ? `直接放了很多页的目录：${needs.crowded.map((c) => `${c.folder}/（${c.count}）`).join("、")}。先处理 ${needs.crowded[0].folder}/：用 list_pages(folder="${needs.crowded[0].folder}", direct=true, limit=${ORGANIZE_PAGES}) 读标题和摘要，按主题拆成子目录。这一轮最多处理 ${ORGANIZE_PAGES} 页，没处理完的留给下一轮。`
      : "",
    needs.unnamed.length
      ? `这些目录的名字是英文，里面的页面是中文的，用户看目录认不出放的是什么：${needs.unnamed.slice(0, 40).map((u) => `${u.folder}/（${u.count} 页）`).join("、")}${needs.unnamed.length > 40 ? ` 等 ${needs.unnamed.length} 个` : ""}。给缺少显示名的目录写一页 index，用简短中文标题说明内容，保留产品和系统的专名。只改显示名时不移动目录。`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "wiki-organizer", spaceId, task, [spaceId]);
  const after = (await inspectOrganization(ctx.app, spaceId)).heads;
  const now = new Set(after.map((p) => p.slug));
  // Pages that left their path, and folders that got a title of their own.
  const again = organizeNeeds(after, listSections(ctx.app, spaceId));
  const moved = before.filter((p) => !now.has(p.slug)).length + Math.max(0, needs.unnamed.length - again.unnamed.length);
  const round = input.round ?? 1;
  if (moved > 0 && (again.loose.length || again.crowded.length || again.unnamed.length) && round < ORGANIZE_ROUNDS && await can(ctx.app, userId, "wiki.write", spaceId))
    await createRun(ctx.app, { kind: "wiki-organize", spaceId, userId, title: "整理 Wiki 目录（续）", input: { round: round + 1, auto: (ctx.run.input as { auto?: boolean }).auto }, parentId: ctx.run.parentId ?? undefined });
  const q = await quietOf(ctx, r.text);
  return { ...q, quiet: moved === 0 && q.quiet, moved, loose: again.loose.length, crowded: again.crowded.length, unnamed: again.unnamed.length };
}

// --------------------------------------------------------------------- sync

export async function syncSpace(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!, userId = await runUser(ctx.app, ctx.run.id);
  await requirePerm(ctx.app, userId, "sources.edit", spaceId);
  const sub = await syncSubmodules(ctx.app, spaceId, (text) => ctx.event("status", { text }));
  await requirePerm(ctx.app, userId, "sources.edit", spaceId);
  const report = await syncDirectorySpace(ctx.app, spaceId, (done, total) => ctx.event("status", { text: `同步 ${done}/${total}` }), userId);
  ctx.event("status", { text: `新增 ${report.created}，更新 ${report.updated}，移除 ${report.removed}，未变 ${report.unchanged}` });
  const space = await getSpace(ctx.app, spaceId);
  // The sync is the core's; checking the pages it affected is the wiki module's.
  if ((report.updated || report.removed) && moduleEnabled("wiki") && space.settings.autoLint !== false && await can(ctx.app, userId, "wiki.write", spaceId) && (await listPages(ctx.app, spaceId)).length) {
    const stale = (await stalePages(ctx.app, spaceId, userId)).map(p => p.page_id.slice(spaceId.length + 1));
    const pages = await syncLintPages(ctx.app, spaceId, stale);
    if (pages.length) await createRun(ctx.app, { kind: "wiki-lint", spaceId, userId, title: "检查受影响页面", parentId: ctx.run.id, input: { pages } });
  }
  return { created: report.created, updated: report.updated, removed: report.removed, unchanged: report.unchanged, skipped: report.skipped.length, ...(sub ? { submodules: sub } : {}) };
}

/** Check out submodules of managed clones before indexing. Keep their status on the space for the assistant and web page. */
export async function syncSubmodules(app: App, spaceId: string, onProgress?: (text: string) => void) {
  const s = await getSpace(app, spaceId);
  if (!s.rootPath) return null;
  const { ensureSubmodules, managedCheckout } = await import("../../../kernel/base/repositories.ts");
  const r = await ensureSubmodules(app, s.rootPath, onProgress);
  if (!r.total) return null;
  const info = { ...r, managed: managedCheckout(app, s.rootPath), checkedAt: now() };
  await updateSpace(app, spaceId, { settings: { ...(await getSpace(app, spaceId)).settings, submodules: info } });
  if (r.failed.length) onProgress?.(`${r.failed.length} 个子模块拉取失败（多半是没有读取权限）：${r.failed.map((f) => f.path).join("、")}`);
  else if (!info.managed && r.ready < r.total) onProgress?.(`${r.total - r.ready} 个子模块没有检出；这个仓库由你自己管理，omem 不改动它，需要时在仓库里运行 git submodule update --init --recursive`);
  return info;
}

export async function scheduleSpaceSync(app: App, spaceId: string, userId: string) {
  await requirePerm(app, userId, "sources.edit", spaceId);
  const s = await getSpace(app, spaceId);
  await updateSpace(app, spaceId, { settings: { ...s.settings, syncRequestedAt: now() } });
  return createRun(app, { kind: "sync", spaceId, userId, title: `同步 ${s.name}` });
}
