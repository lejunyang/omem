import { kindBrief } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { OWNER, scopeFor } from "../../../core/users.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { getSpace, relatedIds, updateSpace } from "../../../core/spaces.ts";
import { json, now } from "../../../core/util.ts";
import { syncDirectorySpace } from "../../sources/import.ts";
import { folderOverview, listPages, organizeNeeds, pageExists, staleDetail, syncWiki } from "../store.ts";
import { citeChanges, citeChangesText } from "../../sources/links/cite-anchors.ts";
import { createRun, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { agent, quietOf } from "../../../kernel/agent/jobs/role.ts";

// --------------------------------------------------------------------- wiki

/** Compact directory map of a space (files per folder, a few names) to orient planners. */
function sourceMap(app: App, spaceId: string, maxLines = 120) {
  const rows = all<{ uri: string; lines: number }>(
    app.db,
    "select uri, length(text) - length(replace(text, char(10), '')) + 1 lines from sources where space_id = ? and deleted_at is null order by uri",
    spaceId,
  );
  const dirs = new Map<string, { files: number; lines: number; names: string[] }>();
  for (const r of rows) {
    const dir = r.uri.includes("/") ? r.uri.slice(0, r.uri.lastIndexOf("/")) : ".";
    const d = dirs.get(dir) ?? { files: 0, lines: 0, names: [] };
    d.files++;
    d.lines += r.lines;
    if (d.names.length < 6) d.names.push(r.uri.split("/").pop()!);
    dirs.set(dir, d);
  }
  const out = [...dirs].map(([dir, d]) => `${dir}/  ${d.files} 个文件，${d.lines} 行：${d.names.join(", ")}${d.files > d.names.length ? "…" : ""}`);
  return `${rows.length} 个材料。目录概况：\n` + out.slice(0, maxLines).join("\n") + (out.length > maxLines ? `\n…另有 ${out.length - maxLines} 个目录` : "");
}

export async function planWiki(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  const { focus, autoWrite = true, readSpaces, sourceIds } = ctx.run.input as { focus?: string; autoWrite?: boolean; readSpaces?: string[]; sourceIds?: string[] };
  const userId = one<{ user_id: string | null }>(ctx.app.db, "select user_id from runs where id = ?", ctx.run.id)?.user_id ?? OWNER;
  if (!can(ctx.app, userId, "wiki.write", spaceId)) throw new Error("无权写入目标空间的 Wiki");
  const allowed = scopeFor(ctx.app, userId, null);
  const sources = (readSpaces ?? [spaceId]).filter(id => !allowed || allowed.includes(id));
  const existing = listPages(ctx.app, spaceId);
  // The code the plan reads, indexed as it is now; and what related spaces already cover (wiki/checks.ts, verify.ts).
  const { codeSpaces, refreshCodeIndexes } = await import("../checks.ts");
  const indexes = await refreshCodeIndexes(ctx.app, codeSpaces(ctx.app, spaceId, scopeFor(ctx.app, userId, sources)), (text) => ctx.event("status", { text }), undefined, userId);
  const relatedPages = relatedIds(ctx.app, spaceId)
    .filter((id) => !allowed || allowed.includes(id))
    .map((id) => {
      const pages = listPages(ctx.app, id).filter((p) => p.slug !== "index");
      return pages.length ? `空间 ${id}（${pages.length} 页）：\n${pages.length > 60 ? `${folderOverview(pages)}\n用 list_pages(space="${id}", folder=…) 看具体页面` : pages.map((p) => `- ${id}:${p.slug}「${p.title}」`).join("\n")}` : "";
    })
    .filter(Boolean);
  // Chats the plan may draw on: their profiles and what 整理 found in them, with the lines cited, so the
  // planner reads those lines rather than whole chats (sources/chat-brief.ts).
  const brief = await import("../../sources/intake/chat-brief.ts");
  const reader = { userId, scope: scopeFor(ctx.app, userId, sources) ?? sources };
  const chats = sourceIds?.length ? { ids: sourceIds, without: 0 } : brief.organizedChats(ctx.app, reader.scope);
  const chatBlock = [
    brief.chatBrief(ctx.app, chats.ids, reader),
    chats.without ? `另有 ${chats.without} 个聊天材料还没有整理结果：按目录概况和 search 找，要用时读材料。` : "",
  ].filter(Boolean).join("\n\n");
  const r = await agent(
    ctx,
    "wiki-planner",
    spaceId,
    [
      kindBrief(spaceId),
      focus ? `本人的要求：${focus}` : "为这个空间规划完整的 Wiki。",
      indexes.synced.length ? `规划前已同步这些代码空间的索引：${indexes.synced.join("、")}。` : "",
      indexes.notes.join("\n"),
      relatedPages.length ? `相关空间已有的页面（同一主题已经写过的，计划里写明链接过去还是在本空间写）：\n${relatedPages.join("\n\n")}` : "",
      existing.length
        ? `已有页面（${existing.length} 页，路径里的 / 是目录）：\n${existing.length > 80 ? `${folderOverview(existing)}\n页面太多没有逐个列出：用 list_pages(folder=…) 看某个目录里的页面。` : existing.map((p) => `- ${p.slug}「${p.title}」`).join("\n")}`
        : "目前还没有页面。",
      ...(sourceIds?.length ? [] : sources.map(id => `材料空间 ${id}：\n${sourceMap(ctx.app, id)}`)),
      chatBlock,
    ].filter(Boolean).join("\n\n"),
    [spaceId],
    readSpaces,
  );
  const plan = (one<{ output: string }>(ctx.app.db, "select output from runs where id = ?", ctx.run.id)?.output ?? "{}");
  const submitted = json<{ plan?: PageBrief[] }>(plan, {}).plan;
  // An empty plan is an answer too (the pages there are enough, or it only moved some); no plan at all is not.
  // Asked to touch up a page or two, the planner does it itself and has nothing to plan: its writes are the result.
  const wrote = !submitted && !!one(ctx.app.db, "select 1 from run_events where run_id = ? and type = 'tool-write' and json_extract(data, '$.name') in ('write_page', 'move_page') limit 1", ctx.run.id);
  if (!submitted && !wrote) throw new Error("规划没有提交页面计划（submit_plan）");
  const pages = (submitted ?? []) as PageBrief[];
  if (autoWrite && pages.length) {
    // Pages are written with the AI the plan was given, if any; the generation is settled and reported when the last one ends (wiki/verify.ts).
    const existingWrites = all<{ id: string; input: string }>(ctx.app.db, "select id,input from runs where parent_id = ? and kind = 'wiki-write' limit 1000", ctx.run.id)
      .map(r => ({ id: r.id, slug: json<{ brief?: PageBrief }>(r.input, {}).brief?.slug }));
    const writes = pages.map((page) => ({ slug: page.slug, title: page.title, runId: existingWrites.find(w => w.slug === page.slug)?.id ?? createRun(ctx.app, { kind: "wiki-write", spaceId, title: `写作：${page.title}`, input: { brief: page, instructions: focus, readSpaces, ai: ctx.run.input.ai, generation: ctx.run.id }, parentId: ctx.run.id, userId }).id }));
    const { startGeneration } = await import("../verify.ts");
    startGeneration(ctx.app, { id: ctx.run.id, spaceId, userId, planRunId: ctx.run.id, notes: indexes.notes, writes });
  }
  return { summary: r.text.trim(), pages: pages.length, ...(indexes.synced.length ? { synced: indexes.synced } : {}) };
}

export type PageBrief = { slug: string; title: string; kind: string; question: string; outline: string; entry_points: string[]; section?: string; overlap?: { pages: string[]; decision: string; reason: string } };

// The writer writes, the wiki-checker role checks before the page is saved, the writer revises (wiki/verify.ts).
export async function writeWiki(ctx: RunContext) {
  return (await import("../verify.ts")).writeAndVerify(ctx);
}

/** Pages whose cited originals changed since they were written (wiki/store.ts staleDetail: the cited passage, not just the file). */
export function stalePages(app: App, spaceId: string) {
  return staleDetail(app, spaceId).map((p) => ({ page_id: `${spaceId}/${p.slug}`, uris: p.sources.map((s) => s.uri).join(",") }));
}

/** What a wiki-lint run is told about one stale page: its changed sources and, for each cited passage that changed, what it was and what is there now. */
export function staleBrief(app: App, pageId: string, uris: string) {
  const changes = citeChanges(app, `page:${pageId}`);
  const head = `- ${pageId.split("/").slice(1).join("/")}：${uris}`;
  return changes.length ? `${head}\n  变了的引用（行号是页面里写的；核对后说法仍成立用 confirm_page，不成立就改写）：\n${citeChangesText(changes, "  ")}` : head;
}

export async function lintWiki(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  syncWiki(ctx.app, spaceId);
  // An automatic check names the pages it chose (a batch); a manual one looks at all of them.
  const { pages, recheck: requested } = ctx.run.input as { pages?: string[]; recheck?: { page: string; note: string }[] };
  // Periodic upkeep and nightly replay can request a check independently of source changes.
  const recheck = (requested ?? []).filter((p) => pageExists(ctx.app, spaceId, p.page));
  const selected = pages || requested ? new Set([...(pages ?? []), ...recheck.map(p => p.page)]) : null;
  const stale = stalePages(ctx.app, spaceId).filter(s => !selected || selected.has(s.page_id.slice(spaceId.length + 1)));
  if (!stale.length && !recheck.length) return { quiet: true, summary: "没有受影响的页面" };
  const task = [
    stale.length ? `受影响的页面与变化的材料：\n${stale.map((s) => staleBrief(ctx.app, s.page_id, s.uris)).join("\n")}` : "",
    recheck.length ? `需复查的页面：对照它引用的材料和最近的材料逐段核对，过时的改掉或标出：\n${recheck.map((p) => `- ${p.page}：${p.note}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  const r = await agent(ctx, "wiki-linter", spaceId, task);
  return { ...quietOf(ctx, r.text), pages: new Set([...stale.map(s => s.page_id.slice(spaceId.length + 1)), ...recheck.map(p => p.page)]).size };
}

/** Pages one folder pass looks at (the rest of a crowded folder goes to the next pass). */
const ORGANIZE_PAGES = 150;
const ORGANIZE_ROUNDS = 12;

/**
 * Sort a space's pages into folders: pages left at the top level, folders that hold too many
 * pages directly, and folders whose name a reader of the pages cannot tell (Latin letters over
 * Chinese pages, no index title). The role decides folder names and which page goes where
 * (move_page); a long backlog carries on in the next run while a pass still changes something.
 */
export async function organizeWiki(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  const input = ctx.run.input as { round?: number };
  syncWiki(ctx.app, spaceId);
  const before = listPages(ctx.app, spaceId);
  const needs = organizeNeeds(before);
  if (!needs.loose.length && !needs.crowded.length && !needs.unnamed.length) return { quiet: true, moved: 0, summary: "目录已经整齐" };
  const titles = new Map(before.map((p) => [p.slug, p.title]));
  const line = (slug: string) => `- ${slug}「${titles.get(slug)}」`;
  const task = [
    `这个空间的 Wiki 现有目录：\n${folderOverview(before)}`,
    needs.loose.length ? `顶层有 ${needs.loose.length} 页没放进目录（index 不算）：\n${needs.loose.slice(0, 80).map(line).join("\n")}${needs.loose.length > 80 ? `\n…另有 ${needs.loose.length - 80} 页` : ""}` : "",
    needs.crowded.length
      ? `直接放了很多页的目录：${needs.crowded.map((c) => `${c.folder}/（${c.count}）`).join("、")}。先处理 ${needs.crowded[0].folder}/：用 list_pages(folder="${needs.crowded[0].folder}", direct=true, limit=${ORGANIZE_PAGES}) 读标题和摘要，按主题拆成子目录。这一轮最多处理 ${ORGANIZE_PAGES} 页，没处理完的留给下一轮。`
      : "",
    needs.unnamed.length
      ? `这些目录的名字是英文，里面的页面是中文的，用户看目录认不出放的是什么：${needs.unnamed.slice(0, 40).map((u) => `${u.folder}/（${u.count} 页）`).join("、")}${needs.unnamed.length > 40 ? ` 等 ${needs.unnamed.length} 个` : ""}。按“目录名”一节处理：能用中文说清的整个目录改名，产品名、系统名这类本来就是英文的写一页 index 说明。`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "wiki-organizer", spaceId, task, [spaceId]);
  const after = listPages(ctx.app, spaceId);
  const now = new Set(after.map((p) => p.slug));
  // Pages that left their path, and folders that got a title of their own.
  const moved = before.filter((p) => !now.has(p.slug)).length + Math.max(0, needs.unnamed.length - organizeNeeds(after).unnamed.length);
  const again = organizeNeeds(after);
  const round = input.round ?? 1;
  if (moved > 0 && (again.loose.length || again.crowded.length || again.unnamed.length) && round < ORGANIZE_ROUNDS)
    createRun(ctx.app, { kind: "wiki-organize", spaceId, userId: runUser(ctx.app, ctx.run.id), title: "整理 Wiki 目录（续）", input: { round: round + 1, auto: (ctx.run.input as { auto?: boolean }).auto }, parentId: ctx.run.parentId ?? undefined });
  const q = quietOf(ctx, r.text);
  return { ...q, quiet: moved === 0 && q.quiet, moved, loose: again.loose.length, crowded: again.crowded.length, unnamed: again.unnamed.length };
}

// --------------------------------------------------------------------- sync

export async function syncSpace(ctx: RunContext) {
  const spaceId = ctx.run.spaceId!;
  const sub = await syncSubmodules(ctx.app, spaceId, (text) => ctx.event("status", { text }));
  const report = await syncDirectorySpace(ctx.app, spaceId, (done, total) => ctx.event("status", { text: `同步 ${done}/${total}` }), runUser(ctx.app, ctx.run.id));
  ctx.event("status", { text: `新增 ${report.created}，更新 ${report.updated}，移除 ${report.removed}，未变 ${report.unchanged}` });
  const space = getSpace(ctx.app, spaceId);
  if ((report.updated || report.removed) && listPages(ctx.app, spaceId).length && space.settings.autoLint !== false && stalePages(ctx.app, spaceId).length)
    createRun(ctx.app, { kind: "wiki-lint", spaceId, title: "检查受影响页面", parentId: ctx.run.id });
  return { created: report.created, updated: report.updated, removed: report.removed, unchanged: report.unchanged, skipped: report.skipped.length, ...(sub ? { submodules: sub } : {}) };
}

/**
 * Before indexing a repository space: check out its submodules when omem cloned it, and keep
 * their state on the space (settings.submodules) so the assistant and the web page can say
 * which ones are indexed and why others are not.
 */
export async function syncSubmodules(app: App, spaceId: string, onProgress?: (text: string) => void) {
  const s = getSpace(app, spaceId);
  if (!s.rootPath) return null;
  const { ensureSubmodules, managedCheckout } = await import("../../../kernel/base/repositories.ts");
  const r = await ensureSubmodules(app, s.rootPath, onProgress);
  if (!r.total) return null;
  const info = { ...r, managed: managedCheckout(app, s.rootPath), checkedAt: now() };
  updateSpace(app, spaceId, { settings: { ...getSpace(app, spaceId).settings, submodules: info } });
  if (r.failed.length) onProgress?.(`${r.failed.length} 个子模块拉取失败（多半是没有读取权限）：${r.failed.map((f) => f.path).join("、")}`);
  else if (!info.managed && r.ready < r.total) onProgress?.(`${r.total - r.ready} 个子模块没有检出；这个仓库由你自己管理，omem 不改动它，需要时在仓库里运行 git submodule update --init --recursive`);
  return info;
}

export function scheduleSpaceSync(app: App, spaceId: string) {
  const s = getSpace(app, spaceId);
  updateSpace(app, spaceId, { settings: { ...s.settings, syncRequestedAt: now() } });
  return createRun(app, { kind: "sync", spaceId, title: `同步 ${s.name}` });
}
