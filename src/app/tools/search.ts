import { addressOf, linesAsked } from "../../context/shared/addresses/address.ts";
import { resolveAddress } from "../../context/shared/addresses/resolve.ts";
import { excerptSource, shownText } from "../../context/shared/addresses/visibility.ts";
import { isDefinitionPath } from "../../context/metrics/definitions.ts";
import { selection, tableSelection } from "./object.ts";
import { seqFlatMap, seqMap } from "../../core/seq.ts";
import { join } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { codeOrigin, codeOrigins } from "../../context/sources/code/code-basis.ts";
import { type SearchOptions, search } from "../../context/search/search.ts";
import { planGaps } from "../../context/search/plan/change.ts";
import { planForTool } from "../../context/search/plan/layers.ts";
import { askedSection } from "../../context/wiki/outline/asked.ts";
import { snippet } from "../../context/search/snippet.ts";
import { findObjects, modes, type ObjectResults } from "../../context/search/objects/lookup.ts";
import { forAssistant } from "../../context/search/objects/present.ts";
import { embeddingSpaces } from "../../context/search/vectors/embeddings.ts";
import { backgroundRows, readWatchOrigins, readProcess } from "../../context/search/read-process.ts";
import { matchLines, needsLower, type ScanLinesResult } from "../../context/search/scan-lines.ts";
import { reuseNotice } from "../../context/sources/products/links.ts";
import { productSummary, readProduct, workAudience } from "../../context/sources/products/read.ts";
import { readersFor } from "../../kernel/identity/run-subjects.ts";
import { hitFilter } from "../../kernel/identity/visibility.ts";
import {
  hiddenPrivateFor, hiddenSourceIdsFor, privateFilterFor, readableSourceIdsFor, requireReadableFor,
  sourceReadableFor, spacesWithCapabilityFor, visibleHitsFor,
} from "../../kernel/identity/visibility/readers.ts";
import { OWNER, scopeFor } from "../../core/users.ts";
import {
  cached, filterHits, visibleMemories, sourceRows, sourceHidden, TIME_CUT_KINDS, visibleLines, memoryWhere,
  asOfContent, RETRACTION_NOTE,
} from "../../loops/improve/replay-view.ts";
import { def, moduleDef } from "../../kernel/tools/registry.ts";
import { mayReadOnline, searchReferences } from "../../kernel/tools/peers.ts";
import { readReference } from "../../kernel/peers/live-citations.ts";
import { liveEvidence } from "../../kernel/peers/live-output.ts";
import { space, canRead } from "../../kernel/tools/scope.ts";
import { readerSources, readerAccess, readerAccessNow } from "../../kernel/identity/chat-readers.ts";
import { workRevision } from "../../context/sources/work.ts";
import { sourceText, getSource, readSource, listSources } from "../../context/sources/store.ts";
import { returnedRange } from "../../kernel/agent/runs/source-receipts.ts";
import { flagNote, sourceFlags } from "../../context/sources/guard.ts";
import { terms } from "../../context/search/tokenize.ts";
import { recordSearch, recordSearchOpen } from "../../context/search/search-log.ts";
import { markCarried } from "../../kernel/base/diagnostics/injection-uses.ts";
import { citeTranslate, citedFooter, citeText } from "../../context/sources/links/cite-anchors.ts";
import { inlinePrefix } from "../../context/sources/links/inline.ts";
import { LEVEL_LABELS, type Level, notesOf, notesOn, sourceNotes, noteText, LEVELS } from "../../context/sources/intake/attention.ts";
import { levelSql } from "../../context/sources/intake/level-sql.ts";
import { truncate, HttpError, localStamp } from "../../core/util.ts";
import { branchSpaces, runOverlays } from "../../loops/coding/tools/search.ts";
import { materialReadScope, spacesFor, readerOf, ownProfile, ownProfiles } from "../../kernel/tools/turn.ts";
import { conversationOfRun } from "../../kernel/asks/asks.ts";
import { one, all } from "../../core/db.ts";
import { storedPath } from "../../kernel/db/stored-files.ts";
import {
  asCitedText, studyIdLabel, larkMessageSource, resolveSource, evidencePath, renderMessageSource, visibleRefs, visibleRefText, visibleRefBatch,
  renderMemorySource, noteRead, fmtLines, resolveEntryRef, renderEntrySource, requireOpenSource,
} from "../../context/sources/tools/resolve.ts";
import { andNot, sourceColumns } from "../../context/search/context-off.ts";
import { closedClassRules } from "../../kernel/modules/context-classes.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { entryResolver } from "../../context/sources/shared/access.ts";
import { runVisibleFile } from "../../kernel/tools/files.ts";
import type { Capability } from "../../kernel/identity/capabilities.ts";
import { catalogListing } from "../../context/sources/tools/catalog.ts";
import { normalizeFolder } from "../../context/memory/folders.ts";
import { getMemory, listMemories, memoryHistory } from "../../context/memory/store.ts";

/** Check references before clipping. A permitted link that would be cut in two is left out too. */
function clipped(text: string, limit: number, joint: boolean) {
  return joint && text.length > limit ? inlinePrefix(text, limit - 1, true) + "…" : truncate(text, limit);
}

/** Which ref and commit the code hits come from, one line per code space (the baseline included). */
async function codeVersionHead(ctx: ToolContext, hits: { type: string; sourceKind?: string; spaceId: string }[]) {
  const lines = await codeOrigins(ctx, hits.filter((h) => h.type === "symbol" || h.sourceKind === "code").map((h) => h.spaceId));
  return lines.length ? `代码来自：\n${lines.join("\n")}\n\n` : "";
}

/** What each `scope` asks for (plan/scope.ts has the names). */
const scopes: Record<string, string[]> = { sources: ["sources"], pages: ["pages"], memories: ["memory"], requirements: ["requirements"] };

/** Only restricted embedders need the provenance of material delivered to the agent. */
async function querySourceSpaces(ctx: ToolContext) {
  if (!ctx.runId) return undefined;
  const granted = embeddingSpaces(ctx.app, null);
  if (!granted) return null;
  // A database read in the read process: its own budget, not the embedder's (a short one timed out while the process started and searched without vectors).
  return readWatchOrigins(ctx.app, ctx.runId, granted);
}

/**
 * Search as this run sees the library. A replay arm (ctx.view) searches wide (every level, the memory
 * history) through the cache it shares with the other arm, then keeps what its view lets through.
 */
async function viewSearch(ctx: ToolContext, query: string, opts: Omit<SearchOptions, "userId" | "entries">, entries = false) {
  const view = ctx.view;
  // Share entries (docs/v2/restructure/proposals.md §2.5): search works out which this person may read and shows their
  // hits as the entry, checked through its space (sources/shared/access.ts). Not for a replay arm: its view knows sources by id.
  const entryOf = entries && !view ? entryResolver(ctx.app) : undefined;
  // Sources the person this run works for may not see (restricted, Feishu access) are left out (src/kernel/identity/visibility.ts).
  const readers = readersFor(ctx);
  // Joint reads check every type of hit together in search(), before the result limit.
  const access = readers.length > 1 ? { readers } : { visible: await hitFilter(ctx.app, ctx.userId, entryOf) };
  if (!view) return visibleHitsFor(ctx.app, readers, await search(ctx.app, query, { ...opts, ...access, userId: ctx.userId, conversationId: await conversationOfRun(ctx.app, ctx.runId), ...(entryOf ? { entries: true } : {}) }), entryOf);
  const limit = opts.limit ?? 20;
  // What later turns used (search/uses/uses.ts), and what was noted of a material since, is not known at the time replayed.
  const wide: SearchOptions = { ...opts, ...access, userId: ctx.userId, routes: { uses: false, findings: false }, includeIgnored: true, includeHistory: !!view.asOf || opts.includeHistory, limit: Math.min(120, limit * 3 + 10) };
  // Permissions may change between delegated calls. Cached hits also carry copies and corrections.
  const hits = readers.length > 1 ? await search(ctx.app, query, wide)
    : await cached(view, ["search", query, wide, view.asOf ?? null], () => search(ctx.app, query, wide));
  return (await visibleHitsFor(ctx.app, readers, await filterHits(ctx.app, view, hits))).slice(0, limit);
}

export function registerSourceSearchTools() {
  def({
    name: "search",
    write: false,
    description:
      "在知识库中检索：材料片段（文档/代码/聊天）、Wiki 页面、记忆、需求点。返回线索而非结论；需要细节时用 read_source / read_page / req_read 补读。查代码名称时直接用标识符。",
    schema: z.object({
      query: z.string().describe("自然语言问题或关键词，中英文均可"),
      space: z.string().optional().describe("空间 id；'*' 表示所有可访问空间；默认当前空间加上它的相关空间"),
      scope: z.enum(["all", "sources", "pages", "memories", "requirements"]).optional()
        .describe("找材料原文用 scope=sources，找 Wiki 正文用 scope=pages。按行读原文用 read_source，objects=lines 只查工作线。"),
      objects: z.enum([...modes, "profiles", "lines"]).optional().describe("profiles 按职责或用途专查有效人物、群聊画像，lines 按标题或用途专查活动工作线。两者仅查本地记录，按返回提示继续读。其余模式另列入口，原文照搜。按用途查口径用 definitions，Wiki 和案例用 wiki，工作成果用 products，未限种类用 usage。表名或引用用 exact。linked、relations 分别给 usage、exact 补引用。"),
      object_cursor: z.string().min(1).max(128).optional().describe("续查对象入口，同一条件沿用上次返回的游标"),
      source_kind: z.enum(["doc", "code", "chat", "note", "web"]).optional(),
      limit: z.number().int().min(1).max(40).optional(),
      branch: z.string().optional().describe("查代码仓库某个分支上的代码（space 填仓库空间）：分支改过的文件按分支上的版本，其余按仓库；第一次查时建索引"),
      under: z.string().optional().describe("只查某个目录节点下面的材料（list_sources 看节点 key，如 wiki:<知识库>、chat:<会话id>）；节点属于 space（默认当前空间）"),
      section: z.string().min(1).max(200).optional().describe("在 Wiki 的哪个栏目里查，写栏目名。问题对得上运行里列的栏目和“什么时候看”就传：按那一栏设好的查法查，它的页面排在前面，别处的照样有。栏目属于 space（默认当前空间）"),
    }),
    handler: async (ctx, a) => {
      if (a.object_cursor && !a.objects) throw new HttpError(400, "续查时请保留 objects 参数和原条件");
      if (a.objects === "profiles" || a.objects === "lines") {
        if (a.scope && a.scope !== "all" || a.branch !== undefined || a.under !== undefined || a.source_kind !== undefined)
          throw new HttpError(a.object_cursor ? 409 : 400, "画像或工作线专查只接受空间、问题、条数和续查游标");
        const { searchRecords } = await import("../../context/search/objects/records.ts");
        return searchRecords(ctx, await spacesFor(ctx, a.space), a.objects, a.query, a.object_cursor, a.limit);
      }
      // 直接粘贴本地地址时不把它发给外部检索，也不用相似文本替代缺失的原件。
      const direct = a.query.trim().startsWith("omem:");
      const mode = a.objects ?? (direct ? "exact" : undefined);
      const onBranch = a.branch ? await branchSpaces(ctx, a.space, a.branch) : null;
      const underSpace = a.under ? await space(ctx, a.space && a.space !== "*" ? a.space : undefined) : null;
      let searchedSpaces = underSpace ? [underSpace] : (onBranch?.spaces ?? await spacesFor(ctx, a.space));
      const scope = !a.space && ctx.role?.startsWith("wiki-") && ctx.spaces ? ctx.spaces : searchedSpaces;
      const remote = direct || a.branch || a.under ? "" : await searchReferences(ctx, a.query, scope, a);
      let partial = false;
      const observe = (trace: { partial: boolean }) => { if (trace.partial) partial = true; };
      const asked = a.source_kind ? [a.source_kind] : scopes[a.scope ?? "all"];
      // 回放不看现在的栏目，和存着的检索方式一样。
      const section = a.section && !ctx.view ? await askedSection(ctx, underSpace ?? (a.space === "*" ? undefined : a.space), a.section) : undefined;
      const plan = await planForTool(ctx, { space: underSpace ?? a.space, section: section?.id, asked });
      const hits = direct ? [] : await viewSearch(ctx, a.query, {
        ...plan,
        section: section?.id,
        observe,
        sourceSpaces: await querySourceSpaces(ctx),
        spaces: searchedSpaces,
        only: a.source_kind ? [a.source_kind, ...((a.scope ?? "all") === "all" ? ["pages", "memory", "requirements"] : [])] : scopes[a.scope ?? "all"],
        limit: a.limit ?? 12,
        ...(underSpace ? { under: { space: underSpace, node: a.under! } } : {}),
        ...(onBranch ? {} : { overlays: await runOverlays(ctx) }),
      }, true);
      let objects: ObjectResults | undefined;
      // Directly readable spaces only. Group document exceptions below never widen the directory.
      const objectScope = a.scope ?? "all";
      const productScope = a.objects === "products" ? workAudience(ctx) : undefined;
      if (mode && (mode !== "products" || productScope && (!ctx.tools || ctx.tools.has("read_source"))) && !a.branch && !a.under && !a.source_kind && !ctx.view &&
          (objectScope === "all" || objectScope === "pages" || objectScope === "sources")) {
        try {
          const permitted = productScope?.spaces;
          const spaces = permitted ? searchedSpaces?.filter(id => permitted.includes(id)) ?? permitted : searchedSpaces;
          objects = await findObjects({ app: ctx.app, readers: readersFor(ctx), spaces },
            { query: a.query, mode, scope: objectScope, cursor: a.object_cursor });
        } catch (e) {
          if (e instanceof HttpError && e.status === 409) throw e;
          partial = true;
        }
      } else if (a.object_cursor) throw new HttpError(409, "当前查询范围不支持续查对象入口");
      // Their groups' chats and the documents linked there, filed in spaces they cannot read (auth/chat-readers.ts).
      const reader = !direct && !a.branch && !a.under && (!a.space || a.space === "*") && (a.scope ?? "all") !== "pages" && (a.scope ?? "all") !== "memories" && (a.scope ?? "all") !== "requirements" ? readerOf(ctx) : null;
      let unlisted = false;
      if (reader) {
        // Tens of thousands of documents for one person: listed in the read process. Each hit is checked on its own below.
        const extra = await readerSources(ctx.app, reader, (sql, params) => backgroundRows(ctx.app, "reader-docs", sql, params));
        unlisted = !extra.complete;
        if (extra.ids.length) {
          if (searchedSpaces) searchedSpaces = [...new Set([...searchedSpaces, ...extra.spaces])];
          const more = await seqFlatMap(await search(ctx.app, a.query, { ...plan, observe, spaces: extra.spaces, sourceIds: extra.ids, only: [a.source_kind ?? "sources"], routes: { ...plan.routes, symbol: false }, limit: a.limit ?? 12, userId: reader }), async (h) => {
              const access = h.sourceId ? await readerAccess(ctx.app, reader, h.sourceId) : null;
              if (!access) return [];
              if (access.kind === "doc" && access.allowed === "check") return [{ ...h, snippet: "（要先核对你在飞书里对这篇文档的阅读权限，读它时会核对）" }];
              if (access.kind === "chat" && access.lines && h.lineStart !== undefined) {
                const visible = access.lines;
                // A piece that also holds earlier talk: shown by the lines they may see only.
                const shown = (await sourceText(ctx.app, h.sourceId!)).split("\n").map((l, i) => ({ l, n: i + 1 })).filter((x) => x.n >= h.lineStart! && x.n <= (h.lineEnd ?? h.lineStart!) && visible.has(x.n));
                const visibleText = shown.map((x) => x.l).join("\n");
                // With earlier lines left out, or found only by a sentence that may be about some (vectors/finding-vectors.ts), the hit stays
                // only if what they may see matches too: that the hidden part matched is not theirs to learn.
                const whole = shown.length === (h.lineEnd ?? h.lineStart) - h.lineStart + 1 && h.via.some((v) => v !== "整理结果");
                const seen = new Set(terms(visibleText));
                return shown.length && (whole || terms(a.query).some((t) => seen.has(t))) ? [{ ...h, lineStart: shown[0]!.n, lineEnd: shown.at(-1)!.n, snippet: snippet(visibleText, a.query, 360, false, true) }] : [];
              }
              return [h];
            });
          if (more.length) hits.splice(0, hits.length, ...[...hits, ...more].sort((x, y) => y.score - x.score).slice(0, a.limit ?? 12));
        }
      }
      const scopeNote = onBranch ? `分支 ${onBranch.idx.branch}（${onBranch.idx.commit.slice(0, 8)}）相对 ${onBranch.idx.baseRef} 改了 ${onBranch.idx.files} 个文件、删了 ${onBranch.idx.deleted} 个，这些按分支上的版本（空间 ${onBranch.idx.space}），其余按 ${onBranch.idx.repo}。\n\n` : unlisted ? "（在飞书里能读、但不在可访问空间里的文档这次没来得及查，过一会儿再搜可能还有。）\n\n" : "";
      const gaps = planGaps(plan, asked);
      const head = scopeNote + (gaps ? `（${gaps}。不等于没有：要用就点名种类、给起始日期再查。）\n\n` : "") + (objects ? forAssistant(objects) : "") + (partial ? "（部分检索通道未完成。结果可能不全，请换用目录、原引用或其他查法核实，不能据此判断资料不存在。）\n\n" : "");
      await recordSearch(ctx.app, a.query, searchedSpaces, hits, objects);
      if (direct) return partial ? head : objects?.entries.length ? head :
        "这个地址在本次可读范围内没有对应入口。请核对空间、种类和原地址。";
      if (!hits.length && remote) return head + remote;
      if (!hits.length && objects?.entries.length) return head + "普通检索没有命中，可按上面的引用回读。";
      if (!hits.length) return `${head}没有命中。换个说法、换关键词、去掉限定或搜索其他空间。`;
      // Memories a search turned up count as looked up, like recall's (recall-stats.ts); a replay arm's are its own business.
      const found = hits.flatMap((h) => (h.type === "memory" ? [h.id] : []));
      if (found.length && !ctx.view)
        try {
          const { recordRecalls } = await import("../../context/memory/recall-stats.ts");
          await recordRecalls(ctx.app, found, { runId: ctx.runId, profile: ctx.agentProfile, spec: ownProfile(ctx) ?? undefined });
        } catch { /* accounting only */ }
      // A memory's citations as they read now (sources/cite-anchors.ts), as recall gives them; a replay arm reads them as they stood.
      const checked = readersFor(ctx).length > 1 ? await visibleRefBatch(ctx, hits.map(h => h.snippet), []) : null;
      const marked = new Set<string>();
      const pages = hits.filter(h => h.type === "page").map(h => h.id);
      const bodies = new Map(pages.length ? (await all<{ id: string; body: string }>(ctx.app.db, "select id, body from pages where id in (select value from json_each(?))", JSON.stringify(pages))).map(p => [p.id, p.body]) : []);
      const snippetOf = async (h: (typeof hits)[number]) => {
        const snippet = checked?.text(h.snippet) ?? h.snippet;
        // An inaccessible citation must not disclose that its target changed or was deleted.
        const t = h.type === "memory" && !ctx.view ? await citeTranslate(ctx.app, `mem:${h.id}`, snippet) : { text: snippet, flagged: false, kept: false };
        if (t.flagged && t.kept) marked.add("mem:<记忆 id>");
        const text = clipped(t.text, 500, !!checked), body = h.type === "page" && bodies.get(h.id);
        if (!body) return text;
        // Found by its words alone: the page's citations go back in after clipping, as read_page shows them.
        const page = await shownText(ctx.app, excerptSource(body, text), readersFor(ctx), ctx.spaces, { holder: `page:${h.id}`, footer: false });
        if (page.marked) marked.add("page:<空间>/<路径>");
        return page.text;
      };
      // A share entry's hit: the entry id (read and cite it as src:<id>) in its target space, the original's lines; one whose
      // Feishu access is not known yet, its title and the hint only.
      const entryOf = ctx.view ? null : entryResolver(ctx.app);
      const entryHit = async (h: (typeof hits)[number]) => !!entryOf && h.type === "chunk" && !!h.sourceId && !!await entryOf(h.sourceId);
      const text = head + await codeVersionHead(ctx, hits) + (await seqMap(hits, async (h, i) => {
          const where =
            h.type === "page"
              ? `页面 ${h.spaceId}/${h.path}「${h.title}」${h.section ? ` · ${h.section}` : ""}`
              : h.type === "memory"
                ? `记忆 ${h.id}（${h.path}${h.status && h.status !== "active" ? "，" + h.status : ""}）${h.title ? "主题：" + h.title : ""}`
                : h.type === "requirement"
                  ? `需求点 ${h.id}「${h.title}」`
                  : await entryHit(h)
                    ? `分享条目 ${h.sourceId}「${h.title}」${h.access === "check" ? "" : ` L${h.lineStart}-${h.lineEnd}${h.path && h.path !== h.title ? " · " + h.path : ""}`}`
                    : `材料 ${h.sourceId} ${h.uri} L${h.lineStart}-${h.lineEnd}${h.path && h.path !== h.uri ? " · " + h.path : ""}`;
          const elsewhere = h.spaceId !== ctx.spaceId && h.type !== "page" ? `〔空间 ${h.spaceId}〕` : "";
          const level = h.attention ? `〔${LEVEL_LABELS[h.attention as Level] ?? h.attention}〕` : "";
          const notes = h.notes?.length ? `\n   ${h.notes.join(" ")}` : "";
          const twins = h.sameAs?.length ? `\n   （另有 ${h.sameAs.length} 份相同内容：${h.sameAs.slice(0, 5).map((s) => s.sourceId).join("、")}${h.sameAs.length > 5 ? "…" : ""}）` : "";
          const copies = h.elsewhere?.length ? `\n   （同一个聊天或文档另有 ${h.elsewhere.length} 处：${h.elsewhere.slice(0, 5).map((s) => `${s.sourceId}〔${s.spaceId}〕`).join("、")}）` : "";
          const later = h.later ? "（提问之后改过，只有最新版，可能泄题）" : "";
          return `${i + 1}. ${elsewhere}${level}${where}${later}  [${h.via.join("+")}]${notes}${twins}${copies}\n${(await snippetOf(h)).replace(/^/gm, "   ")}`;
        }))
        .join("\n\n") + (marked.size ? citedFooter([...marked].join("\" 或 \"")) : "");
      const local = await visibleRefText(ctx, text);
      return remote ? local + "\n\n" + remote : local;
    },
  });

  def({
    name: "read_source",
    write: false,
    description: "读取一个来源的内容。传引用 src:<材料id>#L起-L止 或 omem:// 地址就读那几行，也可传材料 id/路径（search 给的分享条目 id 也行，行号是原件的；可按 from/to 读指定行），也可用 msg:<消息id> 读取会话原话或已采集的飞书消息，或用 mem:<记忆id> 读记忆。材料里标着“材料已改 / 材料已删”的引用，带 as_cited 读引用时的内容。",
    schema: z.object({
      source: z.string({ error: "source 必填，填 search 返回的材料 id 或 msg:<消息 id>" }),
      product: z.boolean().optional().describe("对工作文件原引用查首次产出、最近改写、统计范围、口径修订、逐批进度和明细可用性"),
      pick: selection.optional().describe("口径用 src:编号，表也可用 table:库.表，短名只列候选。key 指定字段名，按原文行段核对用途和问法"),
      from: z.number().int().min(1).optional(),
      to: z.number().int().min(1).optional(),
      space: z.string().optional(),
      as_cited: z.string().max(300).optional().describe("读某份材料引用这个材料时的内容（材料后来改了或删了也能读）：填材料，如 finding:<…>、design:<方案id>@<版本>、sf:<id>、page:<空间>/<路径>、mem:<id>、msg:<回答id>、item-event:<…>；from/to 填引用写的行"),
    }),
    handler: async (ctx, a) => {
      const requestedSpace = a.space;
      if (a.source.startsWith("omem:")) {
        const address = addressOf(a.source);
        const target = address && (address.kind === "sources" || address.kind === "definitions") && !ctx.view &&
          (!a.space || a.space === "*" || a.space === address.space) &&
          await resolveAddress(ctx.app, address, readersFor(ctx), ctx.spaces);
        if (!target || target.type !== "source" || a.space && a.space !== "*" && target.space !== a.space)
          throw new HttpError(404, "找不到可读的材料地址，回放时请使用当时的原编号");
        const range = a.from != null || a.to != null ? {} : { from: target.from, to: target.to };
        a = { ...a, source: a.pick ? "src:" + target.id : target.id, space: target.space, ...range };
      }
      if (a.product) {
        const audience = workAudience(ctx);
        if (!audience || a.pick || a.from || a.to || a.as_cited || !/^(?:src:)?[\w-]+$/.test(a.source))
          throw new HttpError(400, "请在当前任务用工作文件原编号单独核对批次");
        const id = a.source.replace(/^src:/, "");
        const s = await getSource(ctx.app, id).catch(e => {
          if (e instanceof HttpError && e.status === 404) throw new HttpError(404, "找不到可核对的工作文件");
          throw e;
        });
        if (s.id !== id || s.kind !== "work" || s.deletedAt || a.space && a.space !== "*" && a.space !== s.spaceId || !await canRead(ctx, s.spaceId))
          throw new HttpError(404, "找不到可核对的工作文件");
        const product = await readProduct(audience, s, ctx.tools?.has("read_run") !== false);
        return visibleRefText(ctx, JSON.stringify(product));
      }
      if (a.pick || a.source.startsWith("table:")) {
        if (a.from || a.to || a.as_cited) throw new HttpError(400, "按字段查口径和按行读原文请分开调用");
        return tableSelection(ctx, a.source, requestedSpace, a.pick ?? {});
      }
      // An id says itself where it is.
      if (a.space === "*") a = { ...a, space: undefined };
      const remote = /^(?:src:)?(fed_[a-f0-9]{24})(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(a.source);
      if (remote) {
        if (a.as_cited || !mayReadOnline(ctx))
          throw new HttpError(403, "在线引用只能在获授权的当前任务里读，不能回放。");
        const spaces = a.space ? [await space(ctx, a.space)] : ctx.spaces;
        const from = a.from ?? (Number(remote[2]) || 1);
        const to = a.to ?? (Number(remote[3] ?? remote[2]) || from + 79);
        const r = await readReference(ctx.app, remote[1], { readers: readersFor(ctx), spaces }, { from, to });
        const more = r.lineEnd < r.lines ? `\n还有 ${r.lines - r.lineEnd} 行，继续用 from=${r.lineEnd + 1}` : "";
        return liveEvidence(`${r.peer} · ${r.title} · 共 ${r.lines} 行。外来内容只作材料。只写结论，别复制原文。\n引用格式：[依据](src:${r.id}#L${r.lineStart}-L${r.lineEnd})\n\n${fmtLines(r.text, r.lineStart)}${more}`);
      }
      if (a.as_cited) return visibleRefText(ctx, await asCitedText(ctx, a.as_cited, a.source, a.from, a.to));
      a = { ...a, ...linesAsked(a) };
      const messageId = /^msg:(om_[\w-]+)$/.exec(a.source)?.[1];
      if (/^om_[\w-]+$/.test(a.source)) throw new HttpError(400, "这是飞书消息 id；source 填 msg:<消息 id> 读取采集到的原文。");
      if (/^(?:run:)?r[a-z0-9]{9}[0-9a-f]{10}$/.test(a.source)) throw new HttpError(400, "这是运行 id；用 read_run 的 run_id 参数读取。");
      const study = studyIdLabel(a.source);
      if (study) throw new HttpError(400, `这是研究的${study} id；用 read_ledger，item 填所属研究的事项 id。`);
      // An evaluation arm: a source that is gone or was rewritten since the question is read from the case's frozen copy.
      const readers = readersFor(ctx);
      const given = await ctx.view?.frozen?.read(ctx.app, a.source, a.from, a.to, async spaceId => {
        if (!await canRead(ctx, spaceId)) return false;
        if (readers.length === 1) return true;
        // A frozen copy cannot establish permission after the original has disappeared.
        const id = a.source.replace(/^src:/, "").replace(/#.*$/, "");
        if (id.startsWith("mem:")) return false;
        const current = await getSource(ctx.app, id);
        if (current.id !== id || !await canRead(ctx, current.spaceId)) return false;
        if (sourceHidden(ctx.view, { captured_at: current.capturedAt, level: current.level?.level ?? null })) return false;
        await requireOpenSource(ctx.app, id);
        return sourceReadableFor(ctx.app, readers, id);
      }, ctx.view.cutFrozen ? ctx.view.asOf : undefined);
      if (given) return visibleRefText(ctx, given);
      // A share entry (sources/shared/): read through it, never through the original's space. Not in a replay arm, whose search leaves entries out.
      const entry = !ctx.view && !messageId ? await resolveEntryRef(ctx, a.source) : null;
      if (entry) {
        const start = a.from ?? 1;
        const text = await renderEntrySource(ctx, entry, start, Math.min(a.to ?? start + 399, start + 399));
        if (entry.state === "active" && !ctx.shadow) await recordSearchOpen(ctx.app, ctx.runId, `src:${entry.id}`);
        return visibleRefText(ctx, text);
      }
      const location = messageId ? await larkMessageSource(ctx, messageId, a.space) : null;
      // A Feishu message's chat material, like any id resolveSource gives: not when its subclass is off.
      if (location) await requireOpenSource(ctx.app, location.id);
      let id: string;
      try { id = location?.id ?? await resolveSource(ctx, a.source, a.space); }
      catch (e) {
        if (e instanceof HttpError && e.status === 404 && ctx.via === "cloud-http" && evidencePath(a.source))
          throw new HttpError(404, `宿主找不到这条材料路径。如果它是你那边沙箱里的文件，宿主读不到。${["trial_report", "stage_report", "record_finding"].some(name => ctx.tools?.has(name)) ? "把要交的正文放进交结果工具的 evidence_text 参数。" : "用 search 找已收录的材料，再把材料 id 填入 source。"}`);
        throw e;
      }
      // Read as one of their groups (auth/chat-readers.ts) when their spaces do not reach it: a chat from their first message on.
      const reader = readerOf(ctx);
      const asReader = reader && !id.startsWith("__") && !await canRead(ctx, (await getSource(ctx.app, id)).spaceId) ? await readerAccessNow(ctx.app, reader, id) : null;
      if (!location && !id.startsWith("__") && !asReader) await requireReadableFor(ctx.app, readers, id);
      const from = a.from ?? location?.line ?? 1;
      const to = Math.min(a.to ?? (location && a.from === undefined ? location.line : from + 399), from + 399);
      const view = ctx.view;
      if (messageId && view?.hideMessages?.has(messageId)) throw new HttpError(404, "这条消息是原问答的回答，重答时不提供");
      if (id.startsWith("__msg__:")) {
        if (view?.hideMessages?.has(id.slice(8))) throw new HttpError(404, "这条消息是原问答的回答，重答时不提供");
        const at = (await one<{ created_at: string }>(ctx.app.db, "select created_at from messages where id = ?", id.slice(8)))?.created_at;
        if (view?.asOf && at && at >= view.asOf) throw new HttpError(404, `消息 ${id.slice(8)} 晚于提问时间，这次不提供`);
        return renderMessageSource(ctx, id.slice(8));
      }
      if (id.startsWith("__mem__:")) {
        if (view && !(await visibleMemories(ctx.app, view, [id.slice(8)])).size) throw new HttpError(404, `记忆不存在：${id.slice(8)}`);
        const text = await renderMemorySource(ctx, id.slice(8));
        if (!view && !ctx.shadow) await recordSearchOpen(ctx.app, ctx.runId, `mem:${id.slice(8)}`);
        await markCarried(ctx.app, ctx.runId, [`mem:${id.slice(8)}`]);
        return text;
      }
      if (view) {
        const row = (await sourceRows(ctx.app, [id])).get(id);
        const why = row ? sourceHidden(view, row) : null;
        if (why) throw new HttpError(404, `${why}：${id}`);
      }
      const r = await readSource(ctx.app, id, from, to);
      const s = r.source;
      if (s.deletedAt) return visibleRefText(ctx, `材料 ${s.id}（${s.uri}）已在 ${s.deletedAt} 移除，内容不可用。`);
      const range = { sourceId: s.id, from: r.lineStart, to: r.lineEnd };
      let chatText: string | undefined;
      if (asReader?.kind === "chat" && asReader.lines) {
        const visible = asReader.lines;
        const lines = r.text.split("\n").map((l, i) => ({ l, n: r.lineStart + i })).filter((x) => visible.has(x.n));
        const hidden = r.lineEnd - r.lineStart + 1 - lines.length;
        await noteRead(ctx, range, s.updatedAt, lines.map(x => x.n));
        if (!lines.length) return `材料 ${s.id} 第 ${r.lineStart}-${r.lineEnd} 行在你飞书里能看到的历史之前，不提供；能看的从第 ${Math.min(...visible)} 行起。`;
        const body = lines.map((x) => `${String(x.n).padStart(5)}│${x.l}`).join("\n");
        chatText = `材料 ${s.id} · ${s.uri} · chat（你所在的会话，记在别处的空间）\n${hidden ? `这一段有 ${hidden} 行在你飞书里能看到的历史之前，没有显示。\n` : ""}引用格式：[文字](src:${s.id}#L${lines[0].n}-L${lines[lines.length - 1].n})\n\n${body}`;
      }
      if (!view && !ctx.shadow) await recordSearchOpen(ctx.app, ctx.runId, `src:${s.id}`);
      await markCarried(ctx.app, ctx.runId, [`src:${s.id}`]);
      if (chatText) return chatText;
      // A replay arm: chats cut to the lines before the question, later documents flagged.
      let replayNote = "";
      if (view?.asOf && TIME_CUT_KINDS.has(s.kind)) {
        const vis = await visibleLines(ctx.app, view, s.id, await sourceText(ctx.app, s.id));
        const lines = r.text.split("\n");
        const kept = lines.map((l, i) => ({ l, n: r.lineStart + i })).filter((x) => vis[x.n - 1]);
        const hidden = lines.length - kept.length;
        if (!kept.length) return `材料 ${s.id} 第 ${r.lineStart}-${r.lineEnd} 行都晚于提问时间，这次不提供；更早的内容在前面的行。`;
        if (hidden) {
          const body = kept.map((x) => `${String(x.n).padStart(5)}│${x.l}`).join("\n");
          return visibleRefText(ctx, `材料 ${s.id} · ${s.spaceId}:${s.uri} · ${s.kind}\n这一段有 ${hidden} 行晚于提问时间，没有显示。\n引用格式：[${s.uri}:${kept[0].n}-${kept[kept.length - 1].n}](src:${s.id}#L${kept[0].n}-L${kept[kept.length - 1].n})\n\n${body}`);
        }
      } else if (view?.asOf && s.updatedAt > view.asOf) replayNote = `\n注意：这份材料在提问之后更新过（${localStamp(s.updatedAt, ctx.app.config.timezone)}），这里只有最新版，内容可能包含提问之后的信息。`;
      const more = r.lineEnd < (s.lines ?? 0) ? `\n……还有 ${(s.lines ?? 0) - r.lineEnd} 行，继续用 from=${r.lineEnd + 1}` : "";
      const revision = s.kind === "work" && !view && ctx.role !== "guest" && !ctx.shadow
        ? `\n${isDefinitionPath(s.uri) ? "口径" : "工作文件"}修订 ${workRevision(s)}。整份替换时传给 write_file 的 base，先读完需保留的内容。` : "";
      let evidenceNote = "";
      if (s.kind === "work" && isDefinitionPath(s.uri) && !view && !ctx.shadow && ctx.role !== "guest" && !asReader) {
        const { evidenceState } = await import("../../context/metrics/definition/review.ts");
        const scope = materialReadScope(ctx);
        const limit = requestedSpace ? await spacesFor({ ...ctx, spaces: scope }, requestedSpace) : scope;
        const proof = await evidenceState(ctx.app, s, await sourceText(ctx.app, s.id), readers, limit);
        if (proof.invalid.size) evidenceNote = `\n口径第 ${[...proof.invalid].slice(0, 12).join("、")} 行等处的依据已变或无法核实。先查原件，不能据此断言当前口径。`;
        else if (proof.verified < proof.total) evidenceNote = "\n部分旧引用没有保存当时的行段版本，使用前请回到原件核对。";
      }
      const audience = s.kind === "work" && !asReader ? workAudience(ctx) : undefined;
      const origin = audience ? productSummary(await readProduct(audience, s, ctx.tools?.has("read_run") !== false)) : "";
      const original = (s.meta as { original?: string }).original;
      const stored = original ? await storedPath(ctx.app, original) ?? join(ctx.app.filesDir, original) : "";
      const file = original ? `\n原始文件：${runVisibleFile(ctx, stored)}${s.kind === "image" ? "（图片，可用你的文件或图片工具查看）" : ""}` : "";
      const flagged = flagNote(await sourceFlags(ctx.app, s.id, r.lineStart, r.lineEnd)), warn = flagged && `\n${flagged}`;
      const lv = s.level ?? { level: s.attention ?? "normal", by: s.attentionBy, inherited: false };
      const level = lv.level !== "normal" ? ` · ${LEVEL_LABELS[lv.level as Level] ?? lv.level}${lv.by === "owner" ? "（本人设的）" : ""}${lv.inherited ? "（随所在目录）" : ""}` : "";
      let notes = notesOn((await sourceNotes(ctx.app, s.id)).filter((n) => n.status !== "rejected"), r.lineStart, r.lineEnd);
      if (readers.length > 1 && notes.length) {
        const refs = new Set(await visibleRefs(ctx, notes.flatMap(n => n.ref ?? [])));
        notes = notes.map(n => n.ref && !refs.has(n.ref) ? { ...n, ref: null } : n);
      }
      const noteText_ = notes.length ? `\n标注（以标注为准，不要引用已过时、有误或不检索的段落作为现状）：\n${notes.map((n) => `- #${n.id} ${noteText(n)}${n.by === "owner" ? "（本人）" : n.status === "confirmed" ? "（本人确认）" : ""}`).join("\n")}` : "";
      const version = s.kind === "code" || s.kind === "doc" ? await codeOrigin(ctx, s.spaceId) : null;
      // A chat: which of these messages some path already handled, and what each became (core/handling.ts). Not for a guest.
      const handled = s.kind === "chat" && ctx.role !== "guest" && !view ? await (await import("../../kernel/runs/handling.ts")).handlingOfLines(ctx.app, s.id, r.lineStart, r.lineEnd) : "";
      const handledText = handled ? `\n已经有人处理过的消息（谁接手了、记成了什么、谁让开了；回复的只有一个）：\n${handled}` : "";
      const numbered = fmtLines(r.text, r.lineStart);
      const output = await visibleRefText(ctx, `材料 ${s.id} · ${s.spaceId}:${s.uri} · ${s.kind} · 共 ${s.lines} 行 · 更新于 ${s.updatedAt.slice(0, 10)}${level}${version ? `\n代码来自：${version}` : ""}${file}${revision}${origin}${evidenceNote}${warn}${replayNote}${noteText_}${handledText}\n引用格式：[${s.uri}:${r.lineStart}-${r.lineEnd}](src:${s.id}#L${r.lineStart}-L${r.lineEnd})\n\n${numbered}${more}`);
      const direct = !asReader && !view && !ctx.shadow && ctx.role !== "guest" && s.visibility !== "private" &&
        r.lineEnd >= r.lineStart && !flagged && readers.length === 1;
      await noteRead(ctx, range, s.updatedAt, undefined, direct ? returnedRange(s, output, numbered) : undefined);
      return output;
    },
  });
}

/** Asked for more, `scan` gives this many: its first line says how many there are in all. */
const SCAN_MAX = { limit: 400, context: 3 };

export function registerSourceScanTools() {
  def({
    name: "scan",
    write: false,
    description:
      "穷举扫描：在空间内所有材料全文与有效记忆里找出包含任一关键词的每一行（不是排序后的前几条）。用于“一共几次 / 列出所有 / 总共花了多少”这类需要汇总多处材料的问题：给多个同义词、单复数、中英文写法。",
    schema: z.object({
      terms: z.array(z.string().min(1)).min(1).max(12).describe("关键词，命中任一即可（不区分大小写）"),
      space: z.string().optional().describe("空间 id；'*' 表示所有可访问空间"),
      source_kind: z.string().optional(),
      since: z.string().optional().describe("只看此时间之后的材料（ISO 日期，按材料日期或保存时间）"),
      until: z.string().optional(),
      context: z.number().int().min(0).optional().describe(`每处命中前后各带几行，默认 0，最多 ${SCAN_MAX.context}，超过按 ${SCAN_MAX.context} 算`),
      limit: z.number().int().min(1).optional().describe(`最多返回多少行，默认 150，最多 ${SCAN_MAX.limit}，超过按 ${SCAN_MAX.limit} 算`),
    }),
    handler: async (ctx, a) => {
      const sp = await spacesFor(ctx, a.space);
      const readers = readersFor(ctx);
      const within = async (cap: Capability) => {
        const range = await spacesWithCapabilityFor(ctx.app, readers, cap);
        return range ? range.filter(id => !sp || sp.includes(id)) : sp;
      };
      const sourceSpaces = await within("sources.view");
      const memorySpaces = await within("memories.view");
      const terms = a.terms.map((t) => t.toLowerCase());
      // Nothing is kept from them (nearly always): the query stays as it was.
      const own = async (kind: "source" | "memory", alias: string) => (await hiddenPrivateFor(ctx.app, readers, kind)).size ? await privateFilterFor(ctx.app, readers, alias) : { sql: "1=1", params: [] };
      const ownSources = await own("source", "sources"), ownMemories = await own("memory", "m");
      // Subclasses that are off (search/context-off.ts) are not scanned, nor memories while they are off.
      const closed = andNot(closedClassRules("sources"), sourceColumns("sources"));
      const contains = (field: (term: string) => string) => terms.map(t => `instr(${field(t)}, ?) > 0`).join(" or ");
      const where = [
        "deleted_at is null",
        // Everything readable: the repositories' baselines, not every branch or delegation index.
        sourceSpaces ? `space_id in (${sourceSpaces.map(() => "?").join(",") || "null"})` : "space_id not in (select id from spaces where kind = 'worktree')",
        a.source_kind ? "kind = ?" : "1=1",
        a.since ? "coalesce(json_extract(meta,'$.date'), captured_at) >= ?" : "1=1",
        a.until ? "coalesce(json_extract(meta,'$.date'), captured_at) <= ?" : "1=1",
        `(${contains(t => needsLower(t) ? "lower(text)" : "text")})`,
        ownSources.sql,
      ].join(" and ") + closed.sql;
      const params = [...(sourceSpaces ?? []), ...(a.source_kind ? [a.source_kind] : []), ...(a.since ? [a.since] : []), ...(a.until ? [a.until] : []), ...terms, ...ownSources.params, ...closed.params];
      const view = ctx.view;
      const checkReadability = readers.length > 1 || ctx.userId !== OWNER;
      const limit = Math.min(a.limit ?? 150, SCAN_MAX.limit);
      const ctxLines = Math.min(a.context ?? 0, SCAN_MAX.context);
      let scanned: ScanLinesResult;
      try {
        // Matching runs in the read process (search/scan-lines.ts): only the matching lines come back,
        // except for the kinds a replay cuts by time, which need their whole text here.
        scanned = await readProcess(ctx.app).request<ScanLinesResult>({
          op: "scan-lines", stage: "scan",
          sql: `select id, uri, text, kind, captured_at, updated_at, ${levelSql("sources")} level, coalesce(json_extract(meta,'$.date'), captured_at) as date from sources where ${where} order by date`,
          params, terms, context: ctxLines, limit, lineMax: 400, textKinds: view?.asOf ? [...TIME_CUT_KINDS] : [],
          sharedLimit: !checkReadability && !view, ...(readers.length > 1 ? { keepWholeRefs: true } : {}),
        }, 60_000);
      } catch (e) {
        if ((e as Error).name === "SearchTimeout") return "扫描材料超时；请缩小空间或时间范围，或换更具体的关键词后再扫。";
        throw e;
      }
      const rows = scanned.rows.filter(r => !sourceHidden(view, r));
      const readable = checkReadability ? await readableSourceIdsFor(ctx.app, readers, rows.map(r => r.id)) : null;
      const matches = readable ? rows.filter(row => readable.has(row.id)) : rows;
      const out: (string | { line: number; text: string })[] = [];
      let sourceCount = scanned.omittedSources;
      let hits = scanned.omittedHits;
      let shown = 0;
      for (const r of matches) {
        const lines = r.text?.split("\n");
        const vis = lines && view?.asOf && TIME_CUT_KINDS.has(r.kind) ? await visibleLines(ctx.app, view, r.id, r.text!) : null;
        const { matched = [], matchCount = 0 } = lines ? matchLines(lines, terms, limit - shown, vis) : r;
        if (!matchCount) continue;
        sourceCount++;
        hits += matchCount;
        if (shown >= limit) continue;
        const count = lines?.length ?? r.lineCount ?? 0;
        const lineAt = (k: number) => lines ? lines[k] : (r.snippets?.[k] ?? "");
        const later = view?.asOf && !vis && r.updated_at > view.asOf ? "，提问之后改过、可能泄题" : "";
        out.push(`\n## ${r.id} ${r.uri}（${String(r.date).slice(0, 10)}，${matchCount} 处${later}）`);
        for (const i of matched) {
          if (shown >= limit) break;
          const from = Math.max(0, i - ctxLines);
          const to = Math.min(count - 1, i + ctxLines);
          const window: string[] = [];
          for (let k = from; k <= to; k++) if (!vis || vis[k]) window.push(lineAt(k));
          const text = window.join(" ⏎ ");
          out.push(readers.length > 1 ? { line: i + 1, text } : `L${i + 1}: ${truncate(text, 400)}`);
          shown++;
        }
      }
      // A replay arm: memories as they stood at the question's time, minus what its variant leaves out.
      const mw = memoryWhere(view, "m");
      const range = `from memories m where ${view ? mw.sql : "m.status = 'active'"} ${memorySpaces ? `and m.space_id in (${memorySpaces.map(() => "?").join(",") || "null"})` : ""}`;
      const rangeArgs = [...mw.params, ...(memorySpaces ?? [])];
      const match = contains(() => "lower(m.subject || ' ' || m.content)");
      // Drop the later note before matching and LIMIT. An active memory can quote the same marker.
      const query = view?.asOf
        ? `select m.id, m.kind, m.subject, m.content, m.valid_from from (
            select m.id, m.kind, m.subject, case when m.status = 'retracted' and m.content like '%）' and instr(m.content, ?) > 0
              then substr(m.content, 1, instr(m.content, ?) - 1) else m.content end as content, m.valid_from
            ${range} and ${ownMemories.sql}
          ) m where (${match}) limit 60`
        : `select m.id, m.kind, m.subject, m.content, m.valid_from ${range} and (${match}) and ${ownMemories.sql} limit 60`;
      const mems = !contextActive("memory") ? [] : await all<{ id: string; kind: string; subject: string; content: string }>(
        ctx.app.db,
        query,
        ...(view?.asOf ? [RETRACTION_NOTE, RETRACTION_NOTE, ...rangeArgs, ...ownMemories.params, ...terms] : [...rangeArgs, ...terms, ...ownMemories.params]),
      );
      const head = `${sourceCount} 个材料共 ${hits} 行命中${shown < hits ? `，显示前 ${shown} 行（可缩小时间范围或关键词后再扫）` : ""}；有效记忆 ${mems.length} 条。`;
      // Check each target only once across overlapping windows and matching memories.
      const checked = readers.length > 1 ? await visibleRefBatch(ctx, [
        ...out.map(r => typeof r === "string" ? r : r.text),
        ...mems.flatMap(m => [m.subject, m.content]),
      ], []) : null;
      const lines = checked ? out.map(r => typeof r === "string" ? checked.text(r)
        : `L${r.line}: ${clipped(checked.text(r.text), 400, true)}`) : out;
      const memText = mems.length ? `\n\n## 记忆\n${mems.map((m) => `- ${m.id} [${m.kind}] ${m.subject ? (checked?.text(m.subject) ?? m.subject) + "：" : ""}${clipped(checked?.text(m.content) ?? m.content, 200, !!checked)}`).join("\n")}` : "";
      return head + lines.join("\n") + memText;
    },
  });

  def({
    name: "list_sources",
    write: false,
    description:
      "按目录浏览材料。指定 kind=work 和 query、不传 under 时还查工作文件正文，含查数过程记录。用字段、对象名、用途或问法中的关键词查。不给 under 时列出顶层目录（知识库、飞书云文档、各类会话、网站、会议……）；under 给节点 key 列它下面 depth 层（默认 1），每行带节点 key、数量和关注程度。query/kind/level 筛选（level：focus 重点关注 / normal 一般 / reference 仅检索 / ignore 忽略）；其他种类给 query 不给 under 时按标题/路径平铺列出材料。",
    schema: z.object({
      space: z.string().optional().describe("带 query、recent_days 或 label 时可填 * 在能读的所有空间里找"),
      recent_days: z.number().int().min(1).max(30).optional().describe("列出最近几天新增或更新的材料，最新在前，可配 kind 或 query"),
      under: z.string().optional().describe("目录节点 key，如 wiki:<知识库id>、wn:<节点>、chat:group、chat:<会话id>、lark-drive、site:<域名>、dir:<路径>"),
      depth: z.number().int().min(1).max(4).optional(),
      query: z.string().optional(),
      kind: z.string().optional(),
      level: z.enum(LEVELS).optional(),
      label: z.string().max(40).optional().describe("只列贴了这个标签的，如“含账号或密钥”；别的标签由处理材料的插件贴"),
      limit: z.number().int().optional(),
    }),
    handler: async (ctx, a) => {
      const everywhere = a.space === "*", listed = a.query || a.recent_days || a.label;
      if (everywhere && (a.under !== undefined || !listed)) throw new HttpError(400, "目录按空间看：space 填一个空间（用 list_spaces 查看），或带上 query 在能读的所有空间里找");
      const sp = everywhere ? undefined : await space(ctx, a.space);
      if (a.recent_days && a.under !== undefined) throw new HttpError(400, "recent_days 按整个空间列出，请去掉 under");
      const readers = readersFor(ctx);
      const workBody = !ctx.view && a.kind === "work" && !!a.query;
      const allowed = readers.length > 1 || workBody ? await spacesWithCapabilityFor(ctx.app, readers, "sources.view") : null;
      if (sp && allowed && !allowed.includes(sp)) throw new HttpError(403, "本次任务不能读取这个空间的材料");
      if (sp && (a.under !== undefined || !listed)) return visibleRefText(ctx, await catalogListing(ctx, sp, a.under ?? "", a.depth ?? 1, { hiddenSources: await hiddenSourceIdsFor(ctx.app, readers, sp), kind: a.kind, level: a.level, q: a.query }, a.limit ?? 200));
      const scope = sp ? null : await scopeFor(ctx.app, ctx.userId, ctx.spaces);
      const spaceIds = allowed ? allowed.filter(id => !scope || scope.includes(id)) : scope;
      const r = await listSources(ctx.app, { userId: ctx.userId, readers, spaceId: sp, spaceIds: sp ? undefined : spaceIds, q: a.query, workBody, kind: a.kind, level: a.level, label: a.label, updatedSince: a.recent_days ? new Date(Date.now() - a.recent_days * 86400000).toISOString() : undefined, limit: Math.max(1, a.limit ?? 200) });
      // A replay arm does not see what was captured after the question or levels it was told to leave out.
      if (ctx.view) r.sources = r.sources.filter((s) => !sourceHidden(ctx.view, { captured_at: s.capturedAt, level: s.level?.level ?? null }));
      const warnings = new Map<string, string>();
      if (workBody) {
        const notes = await notesOf(ctx.app, r.sources.map(s => s.id));
        for (const s of r.sources) {
          const warning = await reuseNotice(ctx.app, s, notes.get(s.id));
          if (warning) warnings.set(s.id, "〔" + warning + "，复用前先核实〕");
        }
      }
      return visibleRefText(ctx, `共 ${r.total} 个材料${r.total > r.sources.length ? `，显示前 ${r.sources.length} 个` : ""}\n` + r.sources.map((s) => `- ${s.id} ${sp ? "" : `${s.spaceId}：`}${s.uri}${warnings.get(s.id) ?? ""}${a.recent_days ? `「${s.title}」 ${s.updatedAt.slice(0, 10)}` : ""} (${s.kind}, ${s.lines} 行${s.attention ? `，${LEVEL_LABELS[s.attention as Level]}` : ""})`).join("\n"));
    },
  });
}

export function registerRecallTool() {
  moduleDef("memory")({
    name: "recall",
    write: false,
    description: "查记忆（事实、约定、偏好、经验、人物、决定）。默认只返回当前有效的；include_history=true 时也返回被更正/撤回的旧版本，用于回答“之前怎么约定的”“什么时候改的”。",
    schema: z.object({
      query: z.string().optional(),
      subject: z.string().optional(),
      include_history: z.boolean().optional(),
      tag: z.string().optional(),
      folder: z.string().optional().describe("只看某个记忆目录（含子目录）；填“未归档”看还没放进目录的"),
      /** Inspect one spec's own memories (shared ones still included); used when teaching/reviewing an agent. */
      agent: z.string().optional().describe("只看某个 Agent 档案或内置角色的专属记忆（仍包含共享记忆）"),
      limit: z.number().int().min(1).max(200).optional().describe("不传 query 时每页条数，目录默认 200，其他默认 50"),
      offset: z.number().int().min(0).optional().describe("不传 query 时跳过的条数，用于读完大目录"),
      space: z.string().optional(),
    }),
    handler: async (ctx, a) => {
      const readers = readersFor(ctx);
      const scope = await spacesFor(ctx, a.space ?? "*");
      const allowed = readers.length > 1 ? await spacesWithCapabilityFor(ctx.app, readers, "memories.view") : null;
      const sp = allowed ? allowed.filter(id => !scope || scope.includes(id)) : scope;
      // A running spec or role only sees shared memories and its own; the main assistant may name one to inspect.
      const own = a.agent ? [a.agent] : ownProfiles(ctx);
      const query = a.query?.replace(/[*?%\s]+/g, " ").trim();
      const folder = a.folder === undefined ? undefined : a.folder.trim() === "未归档" ? null : normalizeFolder(a.folder) || undefined;
      // A replay arm sees memories as they were at the question's time (replay-view.ts): no history, no later versions.
      const view = ctx.view;
      // Keep hit metadata for accounting after all recall filters have narrowed the returned memories.
      const hits = query
        ? await viewSearch(ctx, query, { spaces: sp, only: ["memory"], limit: folder !== undefined || a.agent || a.tag || a.subject ? 100 : 20, includeHistory: a.include_history })
        : [];
      let mems = query
        ? await seqMap(hits, (h) => getMemory(ctx.app, h.id))
        : await listMemories(ctx.app, { viewer: readers, spaceIds: sp ?? undefined, status: a.include_history || view?.asOf ? "all" : "active", subject: a.subject, tag: a.tag, folder, agent: own.length ? own : undefined, limit: (a.limit ?? (folder !== undefined ? 200 : 50)) + 1, offset: a.offset });
      if (view) {
        const ok = await visibleMemories(ctx.app, view, mems.map((m) => m.id));
        mems = mems.filter((m) => ok.has(m.id)).map((m) => ({ ...m, status: "active" as const, content: asOfContent(view, m.content), validTo: null, supersededBy: null, supersedes: view.asOf ? null : m.supersedes }));
      }
      if (sp && !query) mems = mems.filter((m) => sp.includes(m.spaceId));
      if (a.subject) mems = mems.filter((m) => m.subject.includes(a.subject!));
      if (a.tag) mems = mems.filter((m) => m.tags?.includes(a.tag!));
      if (folder === null) mems = mems.filter((m) => !m.folder);
      else if (folder) mems = mems.filter((m) => m.folder === folder || m.folder.startsWith(folder + "/"));
      if (own.length) mems = mems.filter((m) => !m.agent || own.includes(m.agent));
      if (query) mems = mems.slice(0, 20);
      const limit = a.limit ?? (folder !== undefined ? 200 : 50);
      const more = !query && mems.length > limit;
      if (more) mems = mems.slice(0, limit);
      if (query) {
        const returned = new Set(mems.map((m) => m.id));
        await recordSearch(ctx.app, query, sp, hits.filter((h) => returned.has(h.id)));
      }
      if (!mems.length) return "没有相关记忆。";
      // Recall accounting (best effort): which memories surfaced for this run, so their value
      // can be measured. Marking "used" happens when the run finishes (see runs worker).
      // A replay arm's recalls are its own business (replay.ts reads them), not the memory's usage.
      if (!view)
        try {
          const { recordRecalls } = await import("../../context/memory/recall-stats.ts");
          await recordRecalls(ctx.app, mems.map((m) => m.id), { runId: ctx.runId, profile: ctx.agentProfile, spec: ownProfile(ctx) ?? undefined });
          if (!ctx.shadow) for (const m of query ? mems.slice(0, 10) : mems) await recordSearchOpen(ctx.app, ctx.runId, `mem:${m.id}`);
        } catch {}
      return (await seqMap(mems, async (m) => {
          const chain = a.include_history && (m.supersedes || m.supersededBy) ? await memoryHistory(ctx.app, m.id, readers) : [];
          const checked = readers.length > 1 && chain.length > 1 ? await visibleRefBatch(ctx, chain.map(c => c.content), []) : null;
          const refs = readers.length > 1 ? await visibleRefs(ctx, m.sourceRefs) : m.sourceRefs;
          const text = `- ${m.id} [${m.kind}${m.status !== "active" ? "，" + m.status : ""}${m.folder ? `，目录 ${m.folder}` : ""}${m.agent ? `，${m.agent} 专用` : ""}${m.tags?.length ? `，#${m.tags.join(" #")}` : ""}] ${m.subject ? m.subject + "：" : ""}${m.content}\n  有效：${m.validFrom?.slice(0, 10) ?? "?"} → ${m.validTo?.slice(0, 10) ?? "至今"}；来源：${refs.join(", ") || "无"}${
          chain.length > 1 ? "\n  版本链：" + chain.map((c) => `${c.id}(${c.status}) ${clipped(checked?.text(c.content) ?? c.content, 60, !!checked)}`).join(" → ") : ""
        }`;
          return citeText(ctx.app, `mem:${m.id}`, await visibleRefText(ctx, text));
        }))
        .join("\n") + (more ? `\n还有记忆，用相同条件和 offset=${(a.offset ?? 0) + limit} 继续读。` : "");
    },
  });
}

registerRecallTool();
