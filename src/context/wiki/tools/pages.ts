import { readPageFields } from "../outline/inspection.ts";
import { selection } from "../../../kernel/modules/context-selection.ts";
import { applies, mappingIssues } from "../outline/fields.ts";
import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { def as coreDef, moduleDef } from "../../../kernel/tools/registry.ts";
import {
  listPages, checkSlug, openPage, pageAsOf, pagesWrittenAfter, pageContext, pageExists, writePage,
  appendLog, movePages, confirmPage,
} from "../store.ts";
import { canRead, space, writeSpace } from "../../../kernel/tools/scope.ts";
import { HttpError, now } from "../../../core/util.ts";
import { findSpace } from "../../../core/spaces.ts";
import { upkeepRoles } from "../../../core/config.ts";
import { run } from "../../../core/db.ts";
import { recordSearchOpen } from "../../search/search-log.ts";
import { markCarried } from "../../../kernel/base/diagnostics/injection-uses.ts";
import { materialReadScope, ownProfile, wikiSpace } from "../../../kernel/tools/turn.ts";
import { canonicalSourceId } from "../../sources/links/duplicates.ts";
import { isRestricted } from "../../../kernel/identity/visibility.ts";
import { knownKind, checkKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { keepOwnerSection } from "../../work/work-state.ts";
import { setRunOutput, getRun } from "../../../kernel/agent/run/runs.ts";
import { getMemory } from "../../memory/store.ts";
import { logRejection } from "../../memory/quality.ts";
import { provenance } from "../../memory/tools/validation.ts";
import { wikiRoles } from "../module.ts";
import { beneficiaryFor, readersFor } from "../../../kernel/identity/run-subjects.ts";
import { executionSchema } from "../../../kernel/agent/execution.ts";
import { toolExecution } from "../../../kernel/tools/named-ai.ts";
import { generateWiki } from "../generate.ts";
import { branchSelection } from "../planning/domains.ts";
import { planningReview, writeSelection } from "../planning/preview.ts";
import { checkOnUse } from "../upkeep.ts";
import { nearPages, matchesShelved } from "../pages/near.ts";
import { listShelved, openWikiPage, requireEditable } from "../pages/shelved.ts";
import { requestedPage } from "../pages/kind.ts";
import { pageConflict } from "../pages/revision.ts";
import { listWikiPages, pageListQuery } from "../pages/navigation.ts";
import { addressOf, hrefFor } from "../../shared/addresses/address.ts";
import { shownText } from "../../shared/addresses/visibility.ts";
import { resolveAddress } from "../../shared/addresses/resolve.ts";
import { oldLinks, showExistingPage, showOldDraft, showOldEvidence } from "../planning/old-evidence.ts";
import { checkNewPageLinks, evidenceText } from "../pages/links.ts";
import { pageSent } from "../local-edit.ts";
import { sectionLengthIssue, sectionOf } from "../outline/planning.ts";
import { isNewWiki, needsSamples } from "../outline/state.ts";
import { policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";

// The wiki module's tools (src/context/wiki/module.ts): in the registry only while it is on. add_asks is the search's (its
// asks are also written for memories and by asks-backfill), so it stays a core tool.
const def = moduleDef("wiki");

// 只有任务指定的这一页会进入该轮草稿、核对和生成报告。拆出的页需要独立选题。
function requireAssignedPage(job: Awaited<ReturnType<typeof getRun>> | null, spaceId: string, slug: string) {
  if (job?.kind !== "wiki-write") return;
  const target = (job.input.brief as { slug?: string } | undefined)?.slug;
  if (job.status !== "running" || job.spaceId !== spaceId || target !== slug)
    throw new HttpError(403, "本次只写任务指定的页面。需要另写的主题留给下一次规划，本页保留必要说明和已核实的依据。");
}

export function registerPageReadTools() {
  def({
    name: "list_pages",
    write: false,
    description:
      "按目录浏览 Wiki，或按用户问法、页面名、路径、栏目 id 找已有页面。大库先列目录，detail=compact 只看路径与标题。先确定适用场景和资料时效，再用 read_page 读原文。",
    schema: pageListQuery,
    handler: listWikiPages,
  });

  def({
    name: "read_page",
    write: false,
    description: "读取 Wiki 页面全文，以及反向链接、引用材料和是否过期；页面还有没查清的点（未决问题，不在正文里）时列在最后。",
    schema: z.object({ page: z.string().describe("页面路径（可写成 space/slug）、Wiki 的 omem:// 地址，或与 from_page 配合的相对 .md 链接"), space: z.string().optional(),
      from_page: z.string().optional().describe("相对链接所在页在这个空间的路径，例如 指南/首页。跨空间链接直接传 page。"),
      pick: selection.optional().describe("按原路径只看指定字段。普通知识页的 title、question 和栏目映射的小节，例如 usage、warning。旧页或依据有变时留空") }),
    also: { slug: "page", path: "page" },
    handler: async (ctx, a) => {
      const larkHint = "page 填 omem Wiki 的路径（slug）。手里是飞书知识库节点 token 时，用 lark_doc_fetch 的 doc 参数传完整飞书链接；已收录的文档可用 search 找到材料 id，再用 read_source。";
      if (/^https?:\/\/[^/]+\/(?:wiki|docx)\//i.test(a.page)) throw new HttpError(400, larkHint);
      const explicit = !!a.from_page || a.page.startsWith("omem:") || /^\.\.?\//.test(a.page);
      const address = explicit ? addressOf(a.page, a.from_page
        ? { space: a.space ?? ctx.spaceId, slug: checkSlug(a.from_page) } : undefined) : undefined;
      if (explicit && (address?.kind !== "wiki" || a.space && a.space !== address.space))
        throw new HttpError(400, "需要 Wiki 地址，读取相对路径时请用 from_page 指明链接所在页");
      let sp = address?.space ?? a.space;
      let slug = address?.path ?? a.page.replace(/^wiki:/, "");
      if (!sp && slug.includes("/") && await findSpace(ctx.app, slug.split("/")[0])) [sp, slug] = [slug.split("/")[0], slug.split("/").slice(1).join("/")];
      if (ctx.view?.noPages) throw new HttpError(404, "这次不看 Wiki 页面");
      if (address && !ctx.view) {
        const location = await resolveAddress(ctx.app, address, readersFor(ctx), ctx.spaces);
        if (location?.type !== "page") throw new HttpError(404, "找不到可读的 Wiki 页面");
        [sp, slug] = [location.space, location.slug];
      }
      let id = await space(ctx, sp);
      if (a.pick) return readPageFields(ctx, id, checkSlug(slug), a.pick);
      const readers = readersFor(ctx), frozen = ctx.view?.frozen;
      const frozenPage = await frozen?.page(ctx.app, id, slug, ctx.view?.cutFrozen ? ctx.view.asOf : undefined);
      if (frozenPage) return (await shownText(ctx.app, frozenPage, readers, ctx.spaces, { held: async ref => {
        const copy = frozen!.sources.get(ref);
        return !!copy && await canRead(ctx, copy.spaceId);
      } })).text;
      // The page this writing run is drafting: its draft (wiki/verify.ts).
      const wv = await import("../verify.ts");
      const draft = await wv.draftTarget(ctx.app, ctx.runId, id, checkSlug(slug)) ? await wv.draftOf(ctx.app, ctx.runId!) : null;
      const wikiJob = !!ctx.runId && !ctx.view && !ctx.plugin && !ctx.sourceSpaces &&
        (ctx.role === "wiki-planner" || ctx.role === "wiki-writer" || ctx.role === "wiki-checker");
      if (draft) {
        const { shown, notes } = wikiJob ? await showOldDraft(ctx.app, ctx.runId!, ctx.userId, id, draft, readersFor(ctx), ctx.spaces)
          : { shown: draft.body, notes: "" };
        return [`页面 ${id}/${draft.slug} 的草稿（还没发布，你这次提交的版本）·${draft.kind}\n---\n# ${draft.title}\n> ${draft.summary}\n\n${shown}`, notes].filter(Boolean).join("\n");
      }
      let p: Awaited<ReturnType<typeof openWikiPage>>, instead = "";
      try { p = await (ctx.view ? openPage : openWikiPage)(ctx.app, ctx.userId, id, slug); }
      catch (e) {
        if (!(e instanceof HttpError) || e.status !== 404) throw e;
        const tail = slug.split("/").at(-1) ?? "";
        if (/^[A-Za-z0-9]{20,}$/.test(tail) && /[A-Z]/.test(tail))
          throw new HttpError(404, `没找到 Wiki 页面，这看起来是飞书知识库节点 token。${larkHint}`);
        // A replay is told of no page that may have come after its question.
        if (address || ctx.view) throw e;
        const { one, others } = await nearPages(ctx.app, ctx.userId, ctx.spaces, { spaceId: id, slug: checkSlug(slug), named: !!sp });
        if (!one) throw others.length ? new HttpError(404, `${e.message}。名字相同的：${others.map((o) => `${o.spaceId}/${o.slug}`).join("、")}`) : e;
        instead = `（没有 ${id}/${checkSlug(slug)}，打开的是名字相同的这一页）`;
        [id, slug] = [one.spaceId, one.slug];
        p = await openPage(ctx.app, ctx.userId, id, slug);
      }
      requireOpenClass("pages", { slug: p.slug, kind: p.meta.kind ?? "page" }, `读页面 ${id}/${p.slug}`);
      if ((await pagesWrittenAfter(ctx.app, ctx.view?.asOf, [`${id}/${p.slug}`])).size) throw new HttpError(404, `页面 ${id}/${p.slug} 是提问之后才写的`);
      const asOf = ctx.view?.asOf;
      // A replay reads the page as it was at the question when the library's history has that version.
      const then = asOf && p.updatedAt > asOf ? await pageAsOf(ctx.app, id, p.slug, asOf) : null;
      if (then) return `页面 ${id}/${p.slug} ·${then.meta.kind ?? "page"} · 提问时的版本（${then.at.slice(0, 10)}）\n---\n# ${then.meta.title}\n${then.meta.summary ? "> " + then.meta.summary + "\n" : ""}\n${(await shownText(ctx.app, then.body, readers, ctx.spaces)).text}`;
      if (p.shelved) return `这页在 ${p.shelved.at.slice(0, 10)} 收起了，不再更新。\n页面 ${p.id}\n---\n# ${p.meta.title}\n${p.meta.summary ? "> " + p.meta.summary + "\n" : ""}\n${(await shownText(ctx.app, p.body, readers, ctx.spaces)).text}`;
      const c = await pageContext(ctx.app, id, p.slug, { viewer: ctx.userId, scope: ctx.spaces, readers });
      const { shown, notes: evidenceNotes, whole } = await showExistingPage(ctx.app, p, readers, ctx.spaces,
        wikiJob ? { runId: ctx.runId!, userId: ctx.userId } : undefined);
      // 先看这次打开之前的使用记录，巡检自己读页面时不再排巡检。
      const reading = !ctx.view && !upkeepRoles.has(ownProfile(ctx) ?? "");
      const notice = reading && !ctx.shadow && c.sources.some(s => s.stale) ? await checkOnUse(ctx.app, p) : undefined;
      if (ctx.actor === "agent" && reading)
        await run(ctx.app.db, "insert into page_reads(space_id, slug, day, n) values(?,?,?,1) on conflict(space_id, slug, day) do update set n = n + 1", id, p.slug, new Date().toISOString().slice(0, 10));
      if (!ctx.view && !ctx.shadow) await recordSearchOpen(ctx.app, ctx.runId, `page:${id}/${p.slug}`, c.sources.map(s => `src:${s.sourceId}`));
      await markCarried(ctx.app, ctx.runId, [`page:${id}/${p.slug}`]);
      // A share entry's citation (sources/shared/cites.ts) is named by the entry; one revoked or whose original was deleted says which.
      const stale = c.sources.filter((s) => (s.entry ? s.entry === "active" && s.stale : s.stale || s.deleted));
      const closed = c.sources.filter((s) => s.note);
      // What the page leaves open (wiki/questions.ts): whoever uses the page learns the point is not settled,
      // and a run that can hand an answer in is told how. Not in a replay (it sees the page as it was).
      const may = (t: string) => !ctx.tools || ctx.tools.has(t);
      const canWrite = await (async () => { try { return !!await wikiSpace(ctx, id); } catch { return false; } })();
      const canAnswer = canWrite && may("answer_wiki_question");
      const unsettled = ctx.view ? "" : await (await import("../questions.ts")).readerNote(ctx.app, id, p.slug, { canAnswer, reviewer: canWrite ? undefined : ctx.userId, scope: ctx.spaces, canSettle: canWrite && !canAnswer && may("settle_wiki_question") && may("write_page") });
      return [
        `页面 ${id}/${p.slug}${instead || (p.slug !== slug ? `（原路径 ${slug} 已移到这里）` : "")} ·${p.meta.kind ?? "page"} · 更新于 ${p.meta.updated ?? p.updatedAt.slice(0, 10)}`,
        !ctx.view ? `页链 ${hrefFor({ space: id, kind: "wiki", path: p.slug, fragment: address?.fragment })}` : "",
        !ctx.view && whole && canWrite && p.revision && may("write_page") ? `页面修订 ${p.revision}。整页改写时传给 write_page 的 base。` : "",
        asOf && p.updatedAt > asOf ? "注意：这页在提问之后改过，这里只有最新版，内容可能包含提问之后的信息。" : "",
        notice,
        stale.length ? `注意：${stale.length} 个引用材料在写作后已变化：${stale.map((s) => (s.entry ? `src:${s.sourceId}` : s.uri)).join(", ")}` : "",
        closed.length ? `注意：这些引用读不到了：${closed.map((s) => `src:${s.sourceId}（${s.note}）`).join("、")}` : "",
        `---\n# ${p.meta.title}\n${p.meta.summary ? "> " + p.meta.summary + "\n" : ""}\n${shown}`,
        evidenceNotes,
        c.backlinks.length ? `---\n被这些页面链接：${c.backlinks.map((b) => b.slug).join(", ")}` : "",
        unsettled,
      ]
        .filter(Boolean)
        .join("\n");
    },
  });
}

export function registerWikiLeadTools() {
  def({
    name: "settle_leads",
    description:
      "交线索的结论（只给核查口径、工作文件、没搜到问题的角色用）：不提名的线索一条交一项。outcome：covered（已有的写清了，note 写是哪份）/ not_definition（口径线索不是在定义数据对象，比如查日志、查某一单）/ not_knowledge（没搜到的问题不算知识）/ nothing（工作文件没有要留的，或检索线索确认库里缺，note 写缺什么）/ unclear（查了还判断不了，note 写卡在哪）。要提名的用 nominate_distill，leads 写它来自哪几条。",
    write: true,
    schema: z.object({
      leads: z.array(z.object({
        id: z.string().max(40),
        outcome: z.enum(["covered", "not_definition", "not_knowledge", "nothing", "unclear"]),
        note: z.string().trim().max(300),
      })).min(1).max(30),
    }),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(400, "settle_leads 只在核查线索的运行里用");
      const { settleLeads } = await import("../distill.ts");
      return settleLeads(ctx.app, ctx.runId, a.leads);
    },
  });

  def({
    name: "settle_nominations",
    description:
      "逐条处理这批知识更新建议。要写页面一律用 decision=page，填页面路径，再用 submit_plan 交计划。页面发布后由宿主记为写成。其他结论有 written（新写成的非页面内容）、merged（并进已有的或已有内容已覆盖）、rejected（不写，note 写原因）、later（页面批次写满了页数时，值得写的交回下一批，page 写建议的路径）。written / merged 的 result 写本空间的 page:<路径>、mem:<id> 或 src:<id>；查法批次填一个 skill:<技能名>。两边说法定不下来的照样写，写明待确认，不留给人定。",
    write: true,
    schema: z.object({
      items: z.array(z.object({
        id: z.string().max(40),
        decision: z.enum(["page", "written", "merged", "rejected", "later"]),
        page: z.string().max(200).optional(),
        result: z.array(z.string().max(200)).max(6).optional(),
        note: z.string().trim().max(300).default(""),
      })).min(1).max(30),
    }),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(400, "settle_nominations 只在处理知识更新建议时用");
      const { settleNominations } = await import("../distill.ts");
      return settleNominations(ctx.app, ctx.runId, a.items);
    },
  });
}

export function registerPageWriteTools() {
  // --------------------------------------------------------------- write tools

  def({
    name: "correct_page",
    description: "本人指出 Wiki 页面的一个错误时使用：记下哪里不对和应该是什么，安排修改这页、排查同空间的同类错误，并让以后的核对记住。不用于 Agent 自己的疑问。",
    write: true,
    schema: z.object({ space: z.string().optional(), page: z.string().trim().min(1), wrong: z.string().trim().min(1).max(4000), right: z.string().trim().min(1).max(4000) }),
    handler: async (ctx, a) => {
      const { createCorrection } = await import("../corrections.ts");
      const r = await createCorrection(ctx.app, await wikiSpace(ctx, a.space), { slug: a.page, wrong: a.wrong, right: a.right }, { userId: ctx.userId, parentId: ctx.runId, readable: ctx.spaces, writable: ctx.writable ?? ctx.spaces });
      return JSON.stringify({ ...r, message: "已安排修改和同类排查，尚未完成。" });
    },
  });

  def({
    name: "write_page",
    description:
      "创建一篇 Wiki 页面，或改已有的（Markdown，会进入 Git 历史）。只改几处用 edits，别的字不动；新页和改动大的用 body 交整页。改已有整页先 read_page 并传 base，冲突要重读合并。只有 Wiki 写作角色能新建知识页，其他角色用 nominate_distill 提名缺少的知识页。同空间写 [标题](../目录/页面.md#小节)，跨空间用 read_page 给的 omem:// 页链。材料引用写 [文字](src:<材料id>#L起-L止)，保存时换成可读地址。",
    write: true,
    writes: { output: "wiki-page", kind: "document", label: "Wiki 页面", text: a => a.body ?? a.edits?.map(e => e.new).join("\n") ?? "", target: a => a.page },
    schema: z.object({
      page: z.string().describe("页面路径，如 overview、retrieval/how-search-works；index 是空间目录页"),
      base: z.string().min(1).max(100).optional().describe("读到的页面修订。新建不传。"),
      title: z.string().optional().describe("写整页必填；用 edits 时不改就不填"),
      section: z.string().optional().describe("归哪个栏目（栏目 id）；空间有目录提纲时新页必填，改已有的页不填就保持原来的"),
      asks: z.array(z.string()).optional().describe("用户会怎样问这页；每条 4–80 字，最多 8 条，自动去重修剪"),
      replace_asks: z.boolean().optional().describe("true 替换已有问法（asks=[] 清空）；默认合并保留"),
      summary: z.string().optional().describe("一两句话：用户读完能得到什么；写整页必填，用 edits 时不改就不填"),
      kind: z.string().min(1).optional().describe("可用 index、guide、concept、howto、reference、topic、person、project、log、case 或本空间已注册的插件类型。case：一个解决过的问题（现象、判断、原因、解法、适用条件），按栏目归档，没提纲放 cases/ 下"),
      body: z.string().optional().describe("整页正文 Markdown，不要再写一级标题；和 edits 只用一个"),
      edits: z.array(z.object({ old: z.string().min(1).describe("页面现在的原文，照样抄，要只对得上一处"), new: z.string().describe("改后的文字；删掉就传空") })).min(1).max(40).optional().describe("只改几处时用，不用再交 title、summary、body"),
      space: z.string().optional(),
      reason: z.string().optional().describe("这次修改的原因，写入版本历史"),
      questions: z
        .array(
          z.union([
            z.string().max(500),
            z.object({
              question: z.string().max(500).describe("问题，一句话，答了就能写进页面"),
              why: z.string().max(500).optional().describe("为什么拿不准：查过哪里、哪两份材料说法不同"),
              refs: z.array(z.string()).max(10).optional().describe("相关引用，如 src:<材料id>#L起-L止"),
            }),
          ]),
        )
        .max(20)
        .optional()
        .describe("拿不准、因此没写进页面的点（页面里不写“待确认”）：记成这页的未决问题，不在正文里；之后由 Agent 再查，查不到的留在这页上，以后有人用到这页时再确认，有了答案再写回页面"),
    }),
    handler: async (ctx, sent) => {
      const id = await wikiSpace(ctx, sent.space);
      const slug = checkSlug(sent.page);
      const job = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      requireAssignedPage(job, id, slug);
      const existed = pageExists(ctx.app, id, slug);
      const previous = existed ? await openPage(ctx.app, ctx.userId, id, slug) : null;
      const readers = readersFor(ctx);
      const old = previous && !ctx.view && !ctx.plugin && !ctx.sourceSpaces && ctx.role === "wiki-writer"
        ? await oldLinks(ctx.app, ctx.runId, ctx.userId, previous, readers, ctx.spaces) : undefined;
      const audience = { readers, spaces: ctx.spaces, old };
      const submitted = await pageSent(ctx.app, ctx.runId, slug, () => previous
        ? { title: previous.meta.title, summary: previous.meta.summary ?? "", body: previous.body } : null, sent,
        async body => (await showOldEvidence(ctx.app, body, readers, ctx.spaces, old, !!old, `page:${id}/${slug}`)).changes);
      const a = { ...submitted, body: await evidenceText(ctx.app, submitted.body, audience) };
      if (job?.kind === "wiki-write")
        await checkNewPageLinks(ctx.app, { space: id, slug }, a.body, previous?.body, ctx.userId, ctx.spaces);
      const refuse = async (codes: string[], message: string, status = 400) => {
        // A write_page row records the submitting role and slug, without copying the draft.
        await logRejection(ctx.app, id, { tool: "write_page", kind: ctx.role ?? ctx.spec ?? "agent", content: a.page }, codes.map(code => ({ code })), provenance(ctx));
        throw new HttpError(status, message);
      };
      // A page in a shared space is read by everyone there: it may not quote what only some of them may see.
      if ((await findSpace(ctx.app, id))?.kind !== "personal") {
        // A share entry is no source here: its original's limits are checked with the entry (wiki/checks.ts).
        const cited = [...new Set(await seqMap([...a.body.matchAll(/src:([A-Za-z0-9_-]{6,})/g)], (m) => canonicalSourceId(ctx.app, m[1])))];
        const kept = await seqFilter(cited, (c) => isRestricted(ctx.app, c));
        if (kept.length) await refuse(["cite-restricted"], `共享空间的页面不能引用只对部分人开放的材料：${kept.join("、")}。换成可以公开给空间成员的依据，或写进个人空间。`);
      }
      // The host's checks (wiki/checks.ts): lost entries, citations that do not hold or others cannot open,
      // code named in plain text that could be cited, length. A writing run's own page is a draft until checked (wiki/verify.ts).
      const wc = await import("../checks.ts");
      const wv = await import("../verify.ts");
      const draft = await wv.draftTarget(ctx.app, ctx.runId, id, slug);
      const prior = draft ? await wv.draftOf(ctx.app, ctx.runId!) : null;
      const started = job?.kind === "wiki-write" ? job.output.wikiPageBase : undefined;
      const before = previous ? await evidenceText(ctx.app, previous.body) : null;
      // A page whose evidence was deleted in part: only its covered paragraphs are taken.
      const only = await (await import("../../erasure/rewrite.ts")).coveredOnly(ctx.app, ctx.runId, previous, submitted, audience);
      if (only && "refused" in only) throw new HttpError(400, only.refused);
      if (only) Object.assign(a, { title: only.title, summary: only.summary, body: only.body, edited: true, kind: previous!.meta.kind, asks: undefined, replace_asks: undefined });
      const kind = a.kind ?? previous?.meta.kind ?? "page";
      // Neither the page as it is nor as it would be may be of a closed subclass: a person card does not become a plain page.
      for (const k of new Set([kind, previous?.meta.kind ?? kind])) requireOpenClass("pages", { slug, kind: k }, `写页面 ${id}/${slug}`);
      if (!knownKind(id, kind) && previous?.meta.kind !== kind) throw new HttpError(400, "未注册的页面类型：" + kind);
      // A page somebody asked for in the conversation is theirs to have at once, also when the answering run
      // handed the writing to another agent; what a run finds missing by itself is nominated.
      const forSomeone = await requestedPage(ctx.app, ctx.runId);
      if (!existed && !draft && !forSomeone) await requireEditable(ctx.app, ctx.userId, id, slug);
      if (!existed && !forSomeone && wc.isWikiKnowledgePage(id, slug, kind) && !wikiRoles.some(role => role.name === ctx.role && role.createsPages))
        await refuse(["nomination-required"], "后台运行里只有 Wiki 写作角色可以新建知识页。请用 nominate_distill 提名，kind 填 knowledge，detail 写草稿，refs 写依据，新页省略 target。", 403);
      const section = sectionOf(ctx.app, { spaceId: id, slug, kind, asked: a.section, before: previous?.meta.section, beforeKind: previous?.meta.kind, existed, run: job });
      const check = async (body: string) => wc.checkPageWrite(ctx.app, { spaceId: id, slug, kind, title: a.title, body, before, readable: ctx.spaces, restoreLost: await wv.refusals(ctx.app, ctx.runId, "lost-entries") > 0 || !ctx.runId, writer: { userId: ctx.userId, spaces: ctx.spaces, old, strictScope: job?.kind === "wiki-write" || job?.kind === "wiki-plan" } });
      const checked = await check(a.edited ? a.body : a.body.replace(/^#\s+.+\n+/, ""));
      if (!existed && forSomeone && wc.isWikiKnowledgePage(id, slug, kind) && matchesShelved(await listShelved(ctx.app, ctx.userId, id), slug, a.title))
        checked.notes.push("有一页收起了，恢复它可能更快");
      if (only) {
        // What the rest of the page already had is not this run's to mend, nor its length.
        const had = new Set((await check(before!)).errors.map((e) => e.text));
        checked.errors = checked.errors.filter((e) => !had.has(e.text) && !["too-long", "empty"].includes(e.kind));
      } else checked.errors.push(...sectionLengthIssue(section, checked.body));
      // Diagrams that will not draw (mermaid's own parser, the one the web page uses).
      checked.errors.push(...(await wc.mermaidIssues(only ? only.written : checked.body)));
      // Check the text that will be saved, including the owner's own section.
      const body = before !== null && ctx.actor === "agent" ? keepOwnerSection(before, checked.body) : checked.body;
      const ownerKept = body !== checked.body;
      if (section?.mappings && applies(id, slug, kind)) {
        const mapped = mappingIssues(section, body, previous?.meta.section === section.id ? before ?? undefined : undefined);
        checked.notes.push(...mapped.notes);
        checked.errors.push(...mapped.errors.map(text => ({ kind: "section" as const, text })));
      }
      checked.errors.push(...await checkKind(ctx.app, id, ctx.userId, kind, { slug, title: a.title, body }));
      if (checked.errors.length) {
        const rejected = [...new Set(checked.errors.map((e) => e.kind))];
        await wv.noteWriteCheck(ctx.app, ctx.runId, { rejected });
        await refuse(rejected, `页面没有保存，先改这些地方再提交：\n${checked.errors.map((e, i) => `${i + 1}. ${e.text}`).join("\n")}`);
      }
      if (checked.fixes.length) await wv.noteWriteCheck(ctx.app, ctx.runId, { restored: 1 });
      const questions = (a.questions ?? []).map((q) => (typeof q === "string" ? { question: q } : q)).filter((q) => q.question.trim());
      const notes = checked.notes.length ? `\n${checked.notes.map((n) => `- ${n}`).join("\n")}` : "";
      // A local edit is applied to the exact text read above. Full rewrites must supply a base.
      // A writer's revisions of its own draft never acquire a newer published base.
      const base = prior ? prior.base : a.base !== undefined ? a.base
        : typeof started === "string" || started === null ? started
        : a.edits?.length || only ? previous?.revision ?? null : null;
      if (base === undefined || (previous?.revision ?? null) !== base || (a.base && a.base !== base)) throw pageConflict();
      if (draft) {
        await wv.saveDraft(ctx.app, ctx.runId!, { slug, base, title: a.title, summary: a.summary, kind, section: section?.id, body, edited: a.edited, reason: a.reason, questions, asks: a.asks, replaceAsks: a.replace_asks });
        await setRunOutput(ctx.app, ctx.runId!, { writeNotes: checked.notes });
        return `已保存页面 ${id}/${slug} 的草稿（${wc.textLength(body)} 字）：写作结束后由核对角色对照材料和代码核对，有问题会交回给你改，通过后发布。${notes}`;
      }
      const p = await writePage(ctx.app, id, a.page, { meta: { title: a.title, summary: a.summary, kind, section: section?.id, asks: a.asks }, body }, { base, userId: ctx.userId, ...audience, edited: a.edited, replaceAsks: a.replace_asks, actor: ctx.actor, runId: ctx.runId, message: `${ctx.actor}: ${existed ? "update" : "create"} ${id}/${a.page}${a.reason ? " — " + a.reason : ""}${ctx.runId ? ` (run ${ctx.runId})` : ""}` });
      // The log is read by whoever reads the space: a page kept 仅私下 does not show in it.
      if (p.meta.visibility !== "private") appendLog(ctx.app, id, `${existed ? "更新" : "新建"} [[${p.slug}]]${a.reason ? "：" + a.reason : ""}`);
      if (ctx.runId) await ctx.app.emit({ type: "run-event", runId: ctx.runId, seq: -1, event: { type: "change", data: { entity: "page", id: p.id }, at: new Date().toISOString() } });
      // What the writer was not sure of: kept as the page's open questions (wiki/questions.ts), not in the page.
      const asked = questions.length ? await (await import("../questions.ts")).addQuestions(ctx.app, id, p.slug, questions, { source: "writer", runId: ctx.runId }) : [];
      const c = await pageContext(ctx.app, id, p.slug);
      const folders = !existed && !p.slug.includes("/") && p.slug !== "index" ? [...new Set((await listPages(ctx.app, id)).filter((x) => x.slug.includes("/")).map((x) => x.slug.split("/")[0]))] : [];
      return `已${existed ? "更新" : "创建"}页面 ${p.id}。${ownerKept ? "“本人补充”一节是本人写的，按本人的原文保留（不要改它）。" : ""}引用材料 ${c.sources.length} 个${c.missingLinks.length ? `；这些链接目标还不存在：${c.missingLinks.join(", ")}` : ""}${
      folders.length ? `\n这页放在了顶层；空间里已有目录：${folders.slice(0, 20).join("、")}。有合适的就用 move_page 移进去（旧路径的链接会自动跟过去）。` : ""
    }${asked.length ? `\n记下了这页的 ${asked.length} 个未决问题（不在页面里）。` : ""}${notes}`;
    },
  });

  def({
    name: "settle_wiki_question",
    description:
      "处理 Wiki 页面的一个未决问题（写作时拿不准、没写进页面的点）：查清了并已把结论写进页面就标 resolved；材料里查不到、要有人来确认的标 needs-owner，给出 importance（3 = 不定就会误导用户）。note 写查过哪里、写进了哪一段，或缺什么、该问谁。标成 needs-owner 的留在这页上，以后有人用到这页时再确认，不会为它去问本人。",
    write: true,
    schema: z.object({
      id: z.string().describe("未决问题 id（wq 开头）"),
      outcome: z.enum(["resolved", "needs-owner"]),
      note: z.string().min(1).max(1000),
      importance: z.number().int().min(1).max(3).optional(),
    }),
    handler: async (ctx, a) => {
      const qs = await import("../questions.ts");
      const q = await qs.getQuestion(ctx.app, a.id);
      if (!q) throw new HttpError(404, `没有未决问题 ${a.id}`);
      await wikiSpace(ctx, q.spaceId);
      if (ctx.runId) requireAssignedPage(await getRun(ctx.app, ctx.runId), q.spaceId, q.page);
      if (q.status === "resolved" || q.status === "dropped") return `问题 ${a.id} 已经是 ${q.status}，不用再处理。`;
      await qs.updateQuestion(ctx.app, a.id, { status: a.outcome, note: a.note, ...(a.importance ? { importance: a.importance } : {}) });
      return a.outcome === "resolved" ? `已关掉 ${a.id}。` : `已记为材料里查不到（重要度 ${a.importance ?? q.importance}）：${a.id}，留在这页的未决问题里。`;
    },
  });

  def({
    name: "answer_wiki_question",
    description:
      "Wiki 页面的一个未决问题有了答案时用（read_page 在页面最后列出这页没查清的点和它们的 id）：正在和你说话的人给了答案，或你自己在材料、代码里查到了。记下答案，安排写作把它补进页面并核对，发布后这条问题关掉。只交有依据的答案：猜的、对方自己也不确定的不交。",
    write: true,
    schema: z.object({
      id: z.string().describe("未决问题 id（wq 开头）"),
      answer: z.string().trim().min(1).max(4000).describe("答案，写成能直接放进页面的结论；自己查到的带上引用 src:<材料id>#L起-L止"),
      from: z.string().trim().min(1).max(200).describe("答案从哪来：谁、在哪说的（“本人在对话里说”“小王在项目 A 群里回复”），或“查材料得到”"),
    }),
    handler: async (ctx, a) => {
      const qs = await import("../questions.ts");
      const q = await qs.getQuestion(ctx.app, a.id);
      if (!q) throw new HttpError(404, `没有未决问题 ${a.id}`);
      const spaceId = await wikiSpace(ctx, q.spaceId);
      if (q.status === "resolved" || q.status === "dropped" || q.status === "answered") return `问题 ${a.id} 已经是 ${q.status}，不用再交。`;
      const { writeAnswers } = await import("../verify.ts");
      const runs = await writeAnswers(ctx.app, spaceId, [{ id: a.id, answer: a.answer }], ctx.userId, { from: a.from, parentId: ctx.runId, readable: ctx.spaces, writable: ctx.writable ?? ctx.spaces });
      return runs.length ? `已记下答案，安排了写作把它补进页面 ${spaceId}/${q.page}（核对后发布，这条问题随之关掉）。` : `已记下答案；页面 ${q.page} 已经不在了，没有安排写作。`;
    },
  });

  def({
    name: "move_page",
    description:
      "移动或改名 Wiki 页面，或整个目录（from 和 to 都以 / 结尾，如 cases/ → cases/账号/）。页面内容和它引用材料的状态不变；旧路径留作别名（带旧路径的链接、记忆、书签仍能打开），其他页面里的 [[链接]] 会改成新路径。用来把页面放进合适的目录、拆分太挤的目录、给目录改名。一次最多 300 页，index 是空间首页不能移动。",
    write: true,
    schema: z.object({
      moves: z
        .array(z.object({ from: z.string().describe("现在的路径，如 overview；移动整个目录写 cases/"), to: z.string().describe("新路径，如 guides/overview；目录写 kb/cases/") }))
        .min(1)
        .max(300),
      space: z.string().optional(),
      reason: z.string().optional().describe("为什么这样整理，写入版本历史和整理日志"),
    }),
    handler: async (ctx, a) => {
      const id = await wikiSpace(ctx, a.space);
      const r = await movePages(ctx.app, id, a.moves, { actor: ctx.actor, userId: ctx.userId, message: `${ctx.actor}: move ${a.moves.length} entries in ${id}${a.reason ? " — " + a.reason : ""}${ctx.runId ? ` (run ${ctx.runId})` : ""}` });
      appendLog(ctx.app, id, `移动 ${r.moved.length} 页（${r.moved[0].from} → ${r.moved[0].to}${r.moved.length > 1 ? " 等" : ""}）${a.reason ? "：" + a.reason : ""}`);
      return `已移动 ${r.moved.length} 页，改了 ${r.linksFixed} 个页面里的链接。${r.sections.map((s) => `栏目「${s.name}」的目录跟着从 ${s.from}/ 改成 ${s.to}/。`).join("")}${r.moved.slice(0, 12).map((m) => `\n- ${m.from} → ${m.to}`).join("")}${r.moved.length > 12 ? `\n…另有 ${r.moved.length - 12} 页` : ""}`;
    },
  });

  def({
    name: "confirm_page",
    description:
      "核对过一篇 Wiki 页面，它引用的材料虽然变了，但页面的说法仍然成立（没有需要改的）：把页面“引用的材料已变化”的提示清掉，页面内容不变。改了页面用 write_page 即可，不需要再调它。引用的材料已被删除的，提示清不掉，要改写引用。",
    write: true,
    schema: z.object({ page: z.string().describe("页面路径"), space: z.string().optional(), note: z.string().optional().describe("核对了什么，为什么仍然成立") }),
    handler: async (ctx, a) => {
      const id = await wikiSpace(ctx, a.space);
      const r = await confirmPage(ctx.app, id, a.page);
      appendLog(ctx.app, id, `核对 [[${r.id.slice(id.length + 1)}]] 仍然成立${a.note ? "：" + a.note : ""}`);
      return `已记录：页面 ${r.id} 核对过，引用的材料按现在的版本算。${r.deleted.length ? `\n这些引用的材料已被删除，提示还在，需要改写引用：${r.deleted.join("、")}` : ""}`;
    },
  });
}

export function registerAddAsksTool() {
  coreDef({
    name: "add_asks",
    description: "给已有页面或记忆追加用户会问的话，只改问法，不改正文。每条 4–80 字，页面最多 8 条、记忆最多 5 条，自动去重修剪。记忆不生成新版本、不重新复核。",
    write: true,
    schema: z.object({ target: z.string().describe("page:<space>/<slug> 或 mem:<id>"), asks: z.array(z.string()), reason: z.string().optional(), lead: z.string().optional().describe("miss-scout 必填：本批这条线索 id") }),
    handler: async (ctx, a) => {
      const job = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (job?.kind === "wiki-write") throw new HttpError(403, "单页写作用 write_page 的 asks 一起交稿，避免直接改动已发布的页面。");
      if (job?.kind === "asks-backfill" && !(job.input.targets as string[]).includes(a.target)) throw new HttpError(403, "只能补写本批列出的对象");
      if (a.target.startsWith("mem:")) {
        const old = await getMemory(ctx.app, a.target.slice(4));
        await writeSpace(ctx, old.spaceId);
        const { addMemoryAsks } = await import("../../memory/store.ts");
        const { checkMissAskTarget, noteMissAsk } = await import("../miss-scout.ts");
        const lead = ctx.runId ? await checkMissAskTarget(ctx.app, ctx.runId, a.lead, a.target, old.spaceId) : null;
        const m = await addMemoryAsks(ctx.app, old.id, a.asks);
        await noteMissAsk(ctx.app, lead, a.target, JSON.stringify(old.asks) !== JSON.stringify(m.asks));
        if (ctx.runId) await ctx.app.emit({ type: "run-event", runId: ctx.runId, seq: -1, event: { type: "change", data: { entity: "memory", id: m.id }, at: now() } });
        return JSON.stringify({ target: a.target, asks: m.asks });
      }
      const page = /^page:([^/]+)\/(.+)$/.exec(a.target);
      if (!page) throw new HttpError(400, "target 应为 page:<space>/<slug> 或 mem:<id>");
      const spaceId = await wikiSpace(ctx, page[1]);
      const { addPageAsks } = await import("../store.ts");
      const { checkMissAskTarget, noteMissAsk } = await import("../miss-scout.ts");
      const lead = ctx.runId ? await checkMissAskTarget(ctx.app, ctx.runId, a.lead, a.target, spaceId) : null;
      const { page: p, changed } = await addPageAsks(ctx.app, spaceId, page[2], a.asks, a.reason);
      await noteMissAsk(ctx.app, lead, `page:${p.id}`, changed);
      if (ctx.runId) await ctx.app.emit({ type: "run-event", runId: ctx.runId, seq: -1, event: { type: "change", data: { entity: "page", id: p.id }, at: now() } });
      return JSON.stringify({ target: `page:${p.id}`, asks: p.meta.asks });
    },
  });
}

export function registerGenerateWikiTool() {
  def({
    name: "generate_wiki",
    description: "生成或重新规划空间 Wiki：与网页和 CLI 相同，先由 wiki-planner 调查并规划目录，再由 wiki-writer 逐页写作。不要自己写正文或用 run_agent 调用这些内置角色。只改已有的一两页时传 pages，直接交给写作、不重新规划。返回规划运行 ID；规划完成不代表所有页面已写完，用 read_run 查看子运行。",
    write: true,
    schema: z.object({
      space: z.string().optional().describe("Wiki 写入空间；不填为当前空间"),
      focus: z.string().optional().describe("完整要求：用户、范围、资料优先级、图文要求、已有草稿和材料线索；会传给规划和每页写作"),
      source_spaces: z.array(z.string()).optional().describe("额外只读材料空间，如前端、后端和文档空间；不填使用目标的相关空间"),
      auto_write: z.boolean().optional().describe("只调查和规划时设 false，不写首页、不移页、不提交提纲。默认 true"),
      branches: branchSelection.optional().describe("本次重点调查的材料分支，用 list_wiki_sections 在本空间查 under，最多 12 个"),
      plan_id: z.string().min(1).optional().describe("本人已做的只规划运行，单给编号查看计划。要写其中几页，再给 revision 和 selected"),
      revision: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("刚查看的规划修订"),
      selected: z.array(z.string().min(1)).min(1).max(100).optional().describe("本人明确选定要写的计划内页面路径，和 plan_id、revision 一起传"),
      pages: z.array(z.string()).max(30).optional().describe("只修改这些已有页面（slug）：不规划，每页直接交给写作，focus 写清改什么。要改一两页已有内容时用它，不要为此重新规划整个空间"),
      execution: executionSchema.optional().describe("规划和每页写作用的 AI 的临时选择；已经在跑的 Wiki 要换 AI 用 switch_run_ai"),
    }),
    handler: async (ctx, a) => {
      const userId = beneficiaryFor(ctx);
      const space = await wikiSpace(ctx, a.space), isNew = await isNewWiki(ctx.app, space), sampling = await needsSamples(ctx.app, space) && a.auto_write !== false;
      const readable = materialReadScope(ctx);
      if (a.plan_id || a.revision || a.selected) {
        if (!a.plan_id || !!a.revision !== !!a.selected || a.pages || a.branches || a.focus || a.source_spaces || a.execution || a.auto_write !== undefined)
          throw new HttpError(400, "单传 plan_id 查看预览。写选中页请同时传 plan_id、revision 和 selected，沿用原计划的范围和 AI");
        if (userId !== ctx.userId || ctx.shadow || ctx.view) throw new HttpError(403, "只能查看和继续自己发起的规划");
        if (!a.selected) return JSON.stringify((await planningReview(ctx.app, userId, space, a.plan_id, readable)).plan);
        const result = await writeSelection(ctx.app, userId, space, { runId: a.plan_id, revision: a.revision!, slugs: a.selected }, readable);
        return `已排入写作 ${result.writes} 页，批次 ${result.generation}，沿用本空间的核对设置。`;
      }
      const r = await generateWiki(ctx.app, {
        spaceId: space, focus: a.focus, autoWrite: a.auto_write, sourceSpaces: a.source_spaces, branches: a.branches, ai: await toolExecution(ctx, a.execution, userId, policyScope(ctx.app, "wiki-write")), pages: a.pages,
        userId, parentId: ctx.runId, readable, writable: ctx.writable ?? ctx.spaces,
      });
      const writes = (r as { writeRuns?: string[] }).writeRuns;
      if (a.auto_write === false) return `已安排只规划，运行 ${r.id}。用 generate_wiki(space="${space}", plan_id="${r.id}") 查看计划。不会安排写作或改动首页。`;
      if (writes) return `已安排修改 ${writes.length} 页，写作运行 ${writes.join("、")}，写入空间 ${r.spaceId}。用 read_run 查看；目前尚未完成。`;
      if (isNew) return `空间 ${r.spaceId} 还没有页面，也没有目录提纲：已安排先起草一份提纲提议，运行 ${r.id}，状态 ${r.status}。有权管理这个空间的人采纳后，每个栏目先写一页样张；看过样张再写其余的页。`;
      if (sampling) return `空间 ${r.spaceId} 有目录提纲、还没有页面：已安排规划，运行 ${r.id}，状态 ${r.status}，这次每个栏目只先写一页样张。样张写好后会问要不要照这样继续，选了继续再写其余的页。`;
      return `已安排 Wiki 规划与逐页写作，运行 ${r.id}，状态 ${r.status}，写入空间 ${r.spaceId}。用 read_run 查看计划和写作子运行；目前尚未生成完成。`;
    },
  });
}
