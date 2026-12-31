import { privateItemTurn } from "../../context/items/commitments/access.ts";
import { itemFields, itemSelection } from "./object.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { seqEvery, seqFind, seqMap, seqReplace } from "../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import { HttpError } from "../../core/util.ts";
import { userName, nameForOthers, OWNER, scopeFor } from "../../core/users.ts";
import { def } from "../../kernel/tools/registry.ts";
import { ITEM_KINDS, upsertItem, addItemEvent, getItem, itemEvents, itemAudienceFilter, type ItemEvent } from "../../context/items/store.ts";
import { NEXT_KINDS } from "../../context/items/work/line-schemas.ts";
import { CHANGE_TYPES, addChange } from "../../context/items/changes/changes.ts";
import { refs } from "../../kernel/tools/refs.ts";
import { requireItem, itemAccess, writableParents, itemToolScope } from "../../context/items/access.ts";
import { inScope, space, runThread } from "../../kernel/tools/scope.ts";
import { validateItemRefs } from "../../context/items/work/evidence.ts";
import { all, one } from "../../core/db.ts";
import { ancestorIds, MAX_DEPTH } from "../../context/items/tree.ts";
import { ownTurn, turnLine, notOwnersBusiness } from "../../kernel/tools/turn.ts";
import { itemReferences } from "../../context/items/tools/list.ts";
import { citeText } from "../../context/sources/links/cite-anchors.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { readersFor } from "../../kernel/identity/run-subjects.ts";
import { privateFilter } from "../../kernel/identity/visibility/private.ts";
import { itemTier, requireTier, setTierByPerson } from "../../context/items/tracking/classify.ts";
import { closedClassOf, requireOpenClass } from "../../kernel/modules/context-classes.ts";

/**
 * upsert_item for_user: a group several people here are in, or a document several of them can read, is
 * read once for all of them (agents/jobs.ts readOnce); what is theirs in it is written in their name:
 * made, or their item of it brought up to date (items/read-for.ts). Only by that 整理, only for someone
 * listed for that material, citing only that material's lines, which they must be able to read themselves
 * (the refs are checked as them).
 */
async function forGroupMember(ctx: ToolContext, target: string, refs: string[]) {
  const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
  const groups = (r?.kind === "ingest" ? r.input.groupUsers : undefined) as Record<string, string[]> | undefined;
  if (!groups) throw new HttpError(403, "for_user 只在整理一个有多位 omem 用户的群或文档时可用");
  const people = new Set(Object.values(groups).flat());
  const user = people.has(target) ? target : await seqFind([...people], async (p) => await userName(ctx.app, p) === target || await nameForOthers(ctx.app, p) === target);
  if (!user) throw new HttpError(400, `${target} 不在这次整理的群或文档里：for_user 只能填任务里列出的人`);
  if (user === ctx.userId) return null;
  const cited = refs.filter((x) => x.startsWith("src:")).map((x) => /^src:([A-Za-z0-9_-]+)/.exec(x)?.[1]);
  if (!cited.length || cited.some((id) => !id || !groups[id]?.includes(user)))
    throw new HttpError(400, `写给${await nameForOthers(ctx.app, user)}的事项，source_refs 只能引用他所在的那个群或他能读的那篇文档（任务里列出的材料）的行`);
  return { user, cited: [...new Set(cited as string[])] };
}

export function registerItemUpdateTool() {
  def({
    name: "upsert_item",
    description:
      "创建或更新事项。带标题且无 id 为新建；本人正在讨论工作线时，省略 parent 默认归线，单独传 note 给该线记进展。kind：todo 待办 / waiting 等待某人回复 / reminder 定时提醒 / watch 持续关注某项目或讨论 / decision 需要本人决定 / line 工作线（本人这几周在推进的一条线，只有本人这一轮亲口要时才建；整理任务里写了可以建共同的线时例外）。parent 把事项挂到上层：需求、缺陷、评审挂到它所属的工作线下，缺陷也可以挂在它的需求下，最多三层；null 移出。共同的线（共享空间里几个人一起跟的线）也能挂：事项仍是自己的，挂上去就成了它的跟进人。时间用带时区的 ISO 格式。note 写这次变化的原因，会进入事项时间线。一个需求、一次评审这类要反复回来看的事，用 materials_add 把相关材料挂上：需求和技术文档、群聊（材料）、会话、仓库和分支、要对照的空间；之后 review_branch / delegate_code 传 item_id，评审者和编码 Agent 会读到这些材料。会话和群聊也是这件事“在哪里进行”：你写了事项，宿主会把它关联到你这次所在的会话或群；同一件事在别的会话里也在谈，用 materials_add（kind=conversation，或群聊材料 kind=source）关联过去，不是同一件事用 materials_remove 取消。不是本人这一轮亲口要你建的（整理、巡检、简报、有人找你、规则、唤醒后的轮次）新建时必须写清两件事：why（为什么这是本人的事、而且还没结束）和 follow（要跟的到底是什么：盯什么结果、什么信号算完）；你自己能动手推进的，再用 my_step 写一步。说不清的不要建。宿主再判断一次：站得住的直接建；把握不够的由助手先自己跟着（不提醒、不进列表，也不问本人要不要，有了结果或需要本人时再说）；不是本人的事、已经结束或说不清要跟什么的不建。",
    write: true,
    schema: z.object({
      id: z.string().optional(),
      kind: z.enum(ITEM_KINDS).optional(),
      parent: z.string().nullable().optional().describe("上层事项的 id（它属于的工作线，或缺陷所属的需求）；null 从上层移出。最多三层，只能挂到本人自己的事项下，或他能跟进的共同的线下"),
      title: z.string().optional(),
      why: z.string().trim().max(400).optional().describe("新建、且不是本人这一轮亲口要的事项时必填：一句话说清谁要本人做什么、为什么是他的事——本人自己的话并带引用（src:…#L… 或 msg:…），或它属于本人的哪个「关注」或哪条规则（写名字），或它服务本人近况里正在推进的哪条线。别人负责的事、已经有结果的事不建；说不出来就不要建：有价值的结论写进记忆或页面"),
      follow: z.string().trim().max(300).optional().describe("新建、且不是本人这一轮亲口要的事项时必填：要跟的到底是什么——盯什么结果、出现什么信号算完（“对方给出口径并在群里确认”“缺陷修复上线、提的人回归通过”）。只写得出“留意一下”“跟进一下”的不要建"),
      my_step: z.object({
        text: z.string().trim().min(4).max(200).describe("你自己能动手的一步，写到能直接照做：在哪个仓库或系统、做什么、做到哪"),
        kind: z.enum(NEXT_KINDS).describe("read 读材料理清 / test 写或跑测试 / code 改代码 / ask 去问人 / data 看数据"),
        ask: z.string().trim().min(8).max(120).describe("问本人的一句大白话：这件事是什么、你打算怎么做、能做到哪一步，例如“小王提的这个缺陷指给你了，我可以在项目 A 的仓库里定位并改，评审后给你确认再推送，开始吗？”。部署、验证这类你没有技能或权限做的如实说做不到，不写提交号、分支名、工具名"),
      }).optional().describe("可选：这件事你自己能动手推进时才填（例如指给本人的缺陷，代码在你能读的仓库空间里）。宿主会拿这一句问本人一次，本人点了就按这一步开工。只是盯结果的不填"),
      detail: z.string().optional(),
      status: z.enum(["open", "waiting", "snoozed", "done", "cancelled", "expired"]).optional(),
      priority: z.number().int().min(1).max(3).optional().describe("1 高 2 中 3 低"),
      tier: z.string().optional().describe("需求级别的编号（read_item 的 tier.options）。只在本人这一轮亲口说了按哪一级时填，不要自己判断了填"),
      due_at: z.string().nullable().optional(),
      remind_at: z.string().nullable().optional(),
      waiting_on: z.string().nullable().optional(),
      watch_query: z.string().optional().describe("watch 事项：要关注的内容描述"),
      note: z.string().optional(),
      change_type: z.enum(CHANGE_TYPES).optional().describe("本人对话中记录关键变化时，与 note 同传。省略 id 默认记到当轮工作线。"),
      source_refs: refs,
      source_refs_mode: z.enum(["merge", "replace", "remove"]).optional().describe("默认增量 merge；纠正必须指定 id、note、非空来源及 expected_source_refs"),
      expected_source_refs: refs,
      space: z.string().optional(),
      materials_add: z.array(z.object({
        kind: z.enum(["source", "conversation", "repo", "space", "run", "req", "object"]).describe("source 材料（文档、群聊、网页…）/ conversation 和 omem 的会话 / repo 代码仓库空间加分支 / space 整个空间（如迁移要对照的源仓库）/ run 为它做过的交办或评审 / req 需求树里这次要做的节点（连同它下面的全部）"),
        ref: z.string().describe("source：材料 id（src:… 也可以）；repo / space：空间 id；conversation：会话 id；run：运行 id；req：需求点 id"),
        branch: z.string().optional().describe("repo：分支名"),
        base: z.string().optional().describe("repo：对照的基线分支"),
        note: z.string().max(300).optional().describe("这份材料是什么、怎么用（如“只作参考，实际接口在前端 BFF”）"),
      })).optional(),
      materials_remove: z.array(z.string()).optional().describe("要移除的材料：材料编号，或 kind:ref"),
      for_user: z.string().optional().describe("只在整理有多位 omem 用户的群或文档时：写在这位用户名下（任务里列出的 id）。不带 id 是新建，进他的个人空间（材料在他也能记事项的共享空间里时进那个空间）；带 id 是更新他已有的那件（记进展、改状态）。parent 只能填他自己的线，或任务里列出的共同的线（挂上去他就成了跟进人）。来源只能引用那个群或文档的行"),
    }),
    brief: {
      why: "新建、且不是本人这一轮亲口要的事项时必填：一句话说清谁要本人做什么、为什么是他的事，带引用（src:…#L… 或 msg:…）。别人负责的、已经有结果的不建，说不出来也不要建",
      follow: "新建、且不是本人这一轮亲口要的事项时必填：盯什么结果、出现什么信号算完。只写得出“留意一下”的不要建",
      my_step: "可选：这件事里你自己能动手的一步，宿主拿 ask 问本人一次，本人点了就开工：{text, kind: read|test|code|ask|data, ask}。写法见 omem_help(\"upsert_item\")",
      materials_add: "{kind, ref, branch?, base?, note?}：source 填材料 id，repo（可带 branch、base）和 space 填空间 id，conversation、run、req 填各自的 id；note 写这份材料怎么用",
      for_user: "只在整理有多位 omem 用户的群或文档时用：写在哪位用户名下。写法见 omem_help(\"upsert_item\")",
    },
    handler: async (ctx, a) => {
      // Written for someone else in a group or document read once for everyone (items/read-for.ts).
      let readFor: { user: string; via: string; said?: string } | null = null;
      if (a.for_user !== undefined) {
        const { for_user: target, ...rest } = a;
        const r = await forGroupMember(ctx, target, rest.source_refs ?? []);
        a = rest;
        if (r) {
          const rf = await import("../../context/items/members/read-for.ts");
          // A document read through someone else's copy is cited on their item by their own copy of it.
          const own = async (refs?: string[]) => refs && await rf.refsFor(ctx.app, r.user, refs);
          a = { ...a, ...(a.source_refs ? { source_refs: await own(a.source_refs) } : {}), ...(a.why ? { why: await seqReplace(a.why, /src:[A-Za-z0-9_-]+(?:#L\d+(?:-L\d+)?)?/g, async (x) => (await own([x]))![0]) } : {}) };
          const cited = [...new Set((a.source_refs ?? []).flatMap((x) => /^src:([A-Za-z0-9_-]+)/.exec(x)?.[1] ?? []))];
          const place = await rf.forUserPlace(ctx.app, r.user, cited, { itemId: a.id, parent: a.parent });
          const via = await rf.readForVia(ctx.app, cited);
          // On their timeline it says whose reading it came from; only linking materials or a parent writes no note.
          const linksOnly = !!a.id && Object.entries(a).every(([k, v]) => v === undefined || ["id", "space", "materials_add", "materials_remove", "parent"].includes(k));
          const note = linksOnly ? a.note : [a.note?.trim() || (a.id ? "" : `创建：${a.title ?? ""}`), via.note].filter(Boolean).join("\n");
          readFor = { user: r.user, via: via.title, ...(a.note?.trim() ? { said: a.note.trim() } : {}) };
          // In their name, with what they may read and write: the refs, the gate and the checks below are theirs.
          ctx = { ...ctx, userId: r.user, spaces: await scopeFor(ctx.app, r.user, null), writable: place.writable };
          a = { ...a, ...(a.id ? {} : { space: place.space, parent: a.parent ?? null }), ...(note === undefined ? {} : { note }) };
        }
      }
      const onItsOwn = !await ownTurn(ctx);
      const noteOnly = a.note?.trim() && Object.keys(a).every(k => ["note", "change_type", "source_refs", "space"].includes(k));
      const turn = !a.id && !onItsOwn && a.parent === undefined && a.kind !== "line"
        ? await turnLine(ctx, noteOnly ? "items.operate" : "items.edit") : undefined;
      // Lines off (src/kernel/modules/context-classes.ts): the turn's line takes no new item, and a note for it is refused.
      if (turn && noteOnly) requireOpenClass("items", { kind: "line" }, "把进展记到当轮的工作线上");
      const line = turn && !closedClassOf("items", { kind: "line" }) ? turn : undefined;
      const id = a.id ?? (noteOnly ? line?.id : undefined);
      if (a.tier !== undefined && onItsOwn) throw new HttpError(403, "级别只在本人这一轮亲口说了时改");
      // A key change is what the owner says of an item in their own conversation, with a note of what changed. Anywhere
      // else the call stands without the mark: refused, a third of those notes were never written at all.
      const unmarked = a.change_type && (onItsOwn || !id || !a.note?.trim()) ? `\nchange_type 没有记：它只标本人对话里对一件已有事项说的变化，要带 note。${a.note?.trim() ? "note 按普通进展记下了。" : ""}` : "";
      if (unmarked) a = { ...a, change_type: undefined };
      const operation = id && Object.keys(a).every(key => ["id", "status", "note", "change_type", "space"].includes(key));
      const existing = id ? await requireItem(ctx.app, id, ctx.userId, operation ? "operate" : "write") : null;
      if (existing && !operation && (a.status || a.note)) await requireItem(ctx.app, existing.id, ctx.userId, "operate");
      if (existing) {
        await inScope(ctx, existing.spaceId, "事项", operation ? "items.operate" : "items.edit");
        if (existing.userId !== ctx.userId) throw new HttpError(403, "不能修改他人的事项");
        if (a.space && a.space !== existing.spaceId) throw new HttpError(400, "事项 id 与空间不匹配");
      }
      const userId = ctx.userId;
      const spaceId = existing?.spaceId ?? await space(ctx, a.space);
      if (!existing) await inScope(ctx, spaceId, "事项", "items.edit");
      if (!existing && !await itemAccess(ctx.app, userId, { spaceId, userId }, "write")) throw new HttpError(403, "不能在这个空间创建事项");
      if (a.tier !== undefined) await requireTier(ctx.app, spaceId, a.tier);
      // Removal may revoke stale/deleted refs, but must match this item's exact old set.
      if (a.source_refs_mode !== "remove") await validateItemRefs(ctx.app, a.source_refs ?? [], ctx.userId, ctx.spaces, await runThread(ctx));
      // A 整理 may start a shared line (共同的线, items/shared-lines.ts sharedLinesTask) in a shared space where
      // several people push on one matter: the person it reads for is its 主人; the others join as their items go on it.
      const people = await import("../../context/items/members/people.ts");
      const startsShared = onItsOwn && a.kind === "line" && !existing && !readFor && !!ctx.runId && (await getRun(ctx.app, ctx.runId)).kind === "ingest" && await people.isSharedSpace(ctx.app, spaceId);
      if (!existing && !startsShared) await notOwnersBusiness(ctx, a.source_refs ?? []);
      // Not the owner's own turn: a new item has to say why the owner would want it, and may start as a candidate (items/auto.ts).
      // A work line is the owner's to make (or to take from the nightly proposal card): never on its own.
      if (onItsOwn && a.kind === "line" && existing?.kind !== "line" && !startsShared) throw new HttpError(403, "工作线只由本人建：这不是本人这一轮亲口要的。觉得这几件事该成一条线，在给本人的话里提出来（每晚的近况整理也会提议）");
      if (startsShared) {
        if (!a.why?.trim()) throw new HttpError(400, "建共同的线要用 why 写依据：谁和谁在这里分工推进同一件事（带引用）");
        const norm = (s: string) => s.replace(/[\s「」“”"'·・\-—_/]+/g, "").toLowerCase();
        const same = (await all<{ id: string; title: string }>(ctx.app.db, "select id, title from items where kind = 'line' and parent_id is null and space_id = ? and status not in ('done','cancelled','expired','candidate') limit 200", spaceId))
          .find((l) => norm(l.title) === norm(a.title ?? ""));
        if (same) throw new HttpError(409, `这个空间已经有这条线：${same.id}「${same.title}」。用 parent=${same.id} 把事项挂上去，不要再建`);
      }
      const implicit = !existing && line &&
        (!line.parent_id || (await ancestorIds(ctx.app, line.id)).length + 2 <= MAX_DEPTH) ? line : undefined;
      const parent = a.parent === undefined ? implicit?.id : a.parent;
      // A subclass that is off is not written through this shared tool: no line made, changed, hung under or taken out of.
      const kindOf = async (itemId: string | null | undefined) => itemId ? (await one<{ kind: string }>(ctx.app.db, "select kind from items where id = ?", itemId))?.kind : undefined;
      const moved = parent !== undefined && (parent ?? null) !== (existing?.parentId ?? null) ? [existing?.parentId, parent] : [];
      for (const kind of [a.kind, existing?.kind, ...await seqMap(moved, kindOf)]) if (kind) requireOpenClass("items", { kind }, "经 upsert_item 写这条工作线");
      for (const p of await writableParents(ctx.app, userId, existing?.parentId ?? null, parent)) {
        await inScope(ctx, p.spaceId, "上层事项", "items.edit");
        if (p.userId !== ctx.userId) throw new HttpError(403, "只能挂到本人自己的事项下");
      }
      if (existing && a.parent) await (await import("../../context/items/tree.ts")).checkParent(ctx.app, existing.id, a.parent);
      if (existing?.status === "candidate" && onItsOwn && a.status)
        throw new HttpError(403, `「${existing.title}」是助手先自己跟着的事，转成正式事项或放下由宿主和本人定。可以记进展，不能改它的状态`);
      // The owner's own turn keeping or dropping an item the assistant made on its own is the owner's choice (items/auto-cases.ts).
      const actor = existing && a.status && a.status !== existing.status && !onItsOwn && await (await import("../../context/items/work/auto-cases.ts")).autoInfo(ctx.app, existing.id) ? "user" : ctx.actor;
      let gate: import("../../context/items/work/auto.ts").GateVerdict | null = null;
      if (!existing && onItsOwn && !startsShared) {
        const auto = await import("../../context/items/work/auto.ts");
        if (!a.why) throw new HttpError(400, "这件事不是本人这一轮要你建的：用 why 写一句本人为什么会要它（本人自己的话并带 src:/msg: 引用、它属于哪个「关注」或规则、或它服务本人近况里的哪条线）。说不出来就不要建，有价值的结论写进记忆或页面。");
        if (!a.follow) throw new HttpError(400, "还要用 follow 写清要跟的是什么：盯什么结果、出现什么信号算这件事完了。只写得出“留意一下”的不要建，有价值的结论写进记忆或页面。");
        await validateItemRefs(ctx.app, auto.whyRefs(a.why), ctx.userId, ctx.spaces, await runThread(ctx));
        const same = await auto.sameAutoItem(ctx.app, ctx.userId, a.title ?? "");
        if (same?.candidate) return `同样的事助手已经自己跟着了：${same.id}「${same.title}」，不用再建。有新进展用 upsert_item(id) 记上。`;
        if (same) throw new HttpError(409, `本人最近不要过同样的事项（${same.id}「${same.title}」），不再建。真有新情况，写进记忆或在给本人的话里说`);
        const { creatorOf } = await import("../../context/items/work/auto-cases.ts");
        gate = await auto.gateItem(ctx.app, { kind: a.kind ?? "todo", title: a.title ?? "", detail: a.detail, dueAt: a.due_at, remindAt: a.remind_at, why: a.why, follow: a.follow, step: a.my_step?.text, runId: ctx.runId, creator: await creatorOf(ctx.app, ctx.runId), userId: ctx.userId });
        if (gate.skip) return `没有建「${a.title ?? ""}」（${gate.how}）：看起来不是本人要亲自做、等或定的事，或者已经结束，或者说不清要跟什么。不要换个说法再建；有价值的结论写进记忆或页面，确实要本人知道的在给本人的话里说。`;
      }

      // Only adding or removing materials leaves the item's fields (and its timeline) as they are.
      const { materials_add: materialsAdd, materials_remove: materialsRemove, why: _why, follow: _follow, my_step: myStep, parent: _parent, tier, ...fields } = a;
      const onlyMaterials = existing && Object.entries(fields).every(([k, v]) => k === "id" || k === "space" || v === undefined);
      let item = onlyMaterials ? existing : await upsertItem(
        ctx.app,
        id,
        {
          spaceId: existing ? undefined : spaceId,
          kind: a.kind,
          title: a.title,
          detail: a.detail,
          status: gate && !gate.keep ? "candidate" : a.status,
          priority: a.priority,
          dueAt: a.due_at,
          remindAt: a.remind_at,
          waitingOn: a.waiting_on,
          watch: a.watch_query ? { ...(existing?.watch ?? {}), query: a.watch_query } : undefined,
          note: a.note,
          sourceRefs: a.source_refs,
          sourceRefsMode: a.source_refs_mode,
          expectedSourceRefs: a.expected_source_refs,
          userId: existing ? undefined : ctx.userId,
        },
        actor,
        ctx.runId ?? undefined,
      );
      if (tier !== undefined) await setTierByPerson(ctx.app, item.id, tier, ctx.userId, "agent", ctx.runId ?? undefined);
      if (a.change_type) await addChange(ctx.app, { itemId: item.id, type: a.change_type, summary: a.note!, origin: "owner", refs: a.source_refs, runId: ctx.runId });
      if (gate && a.why) {
        const auto = await import("../../context/items/work/auto.ts");
        await auto.markAuto(ctx.app, item.id, a.why, gate, ctx.runId, a.follow);
        // The one step the assistant offers to take: put to the owner once (items/lines.ts newNextSteps).
        if (myStep) await auto.offerStep(ctx.app, item.id, myStep, ctx.runId);
      }
      // A shared line the 整理 started: the assistant's own until its 主人 keeps it (items/tentative.ts), and its 主人 on it.
      let sharedNote = "";
      if (startsShared) {
        await (await import("../../context/items/tentative.ts")).markTentative(ctx.app, item.id);
        await addItemEvent(ctx.app, item.id, "note", `整理时建的共同的线：${a.why}`, "agent", [], ctx.runId ?? undefined);
        await people.addPerson(ctx.app, item.id, item.userId, {}, "agent");
        sharedNote = `\n这是一条共同的线（主人：${await nameForOthers(ctx.app, item.userId)}）。把各人在这件事上的事项用 parent=${item.id} 挂上来，挂上来的人自动成为跟进人。`;
      }
      // Hung under a line (or a requirement), or taken out: items/parent.ts checks the levels and folds its 关注.
      let parentLine = "";
      if (parent !== undefined && (parent ?? null) !== item.parentId) {
        item = await (await import("../../context/items/parent.ts")).setParent(ctx.app, item.id, parent, ctx.actor, ctx.runId ?? undefined);
        const linked = !!parent && item.parentId !== parent;
        parentLine = implicit ? `\n已挂到《${implicit.title}》下，不属于它的话用 parent: null 移出。` : linked ? `\n它引用了只有${await nameForOthers(ctx.app, item.userId)}读得到的材料，留在原处；共同的线 ${parent}「${(await getItem(ctx.app, parent!)).title}」上登记了他也在跟。` : parent ? `\n归到 ${parent}「${(await getItem(ctx.app, parent)).title}」下面${item.spaceId !== (existing?.spaceId ?? spaceId) ? `（移进了空间 ${item.spaceId}）` : ""}。` : "\n已从上层移出。";
      }
      const { addMaterials, removeMaterials } = await import("../../context/items/work/materials.ts");
      const added = materialsAdd?.length ? await addMaterials(ctx.app, item.id, materialsAdd, ctx.userId, !existing && !onItsOwn ? "user" : ctx.actor, ctx.runId ?? undefined) : [];
      const removed = materialsRemove?.length ? await removeMaterials(ctx.app, item.id, materialsRemove, ctx.userId, ctx.actor) : 0;
      const materialsLine = added.length || removed ? `\n材料：${added.length ? `加入 ${added.map((m) => `#${m.id} ${m.label}`).join("、")}` : ""}${added.length && removed ? "；" : ""}${removed ? `移除 ${removed} 项` : ""}` : "";
      // A problem worked through over several steps is worth keeping as a case (see src/kernel/agent/roles/_common.md).
      const closedWithHistory = existing && item.status === "done" && existing.status !== "done" && (await itemEvents(ctx.app, item.id)).length >= 4;
      const { itemExpiry } = await import("../../context/items/changes/expiry.ts");
      const expiry = existing ? null : await itemExpiry(ctx.app, item);
      const candidate = !existing && item.status === "candidate" ? `\n这件事先由助手自己跟着（${gate?.how ?? ""}）：不提醒、不进事项列表，也不问本人要不要；${(await import("../../context/items/work/auto.ts")).QUIET_DAYS} 天没有新动静就放下。有新进展用 upsert_item(id) 记上。给本人的话里不要说“已建事项、到时提醒”。${gate && myStep ? "你写的那一步会在明早的卡片上问本人一次。" : ""}` : gate && myStep ? "\n你写的那一步会在明早的卡片上问本人一次。" : "";
      // For someone else: on the run's record, and in the one notice they get when the 整理 is done.
      if (readFor && ctx.runId) await (await import("../../context/items/members/read-for.ts")).recordReadFor(ctx.app, ctx.runId, { userId: readFor.user, itemId: item.id, title: item.title, created: !existing, status: item.status, refs: a.source_refs ?? [], via: readFor.via, ...(readFor.said ? { note: readFor.said } : {}) });
      const forWhom = readFor ? `（${await nameForOthers(ctx.app, readFor.user)}的${item.status === "candidate" ? "" : "，宿主会在这次整理结束时告诉他"}）` : "";
      return `${existing ? "已更新" : "已创建"}${forWhom}事项 ${item.id}：[${item.kind}/${item.status}] ${item.title}${expiry ? `（期限：${expiry.text}，之后自动过期）` : ""}${candidate}${sharedNote}${parentLine}${materialsLine}${unmarked}${closedWithHistory ? "\n这件事经过了几轮进展才结束。如果是排查或解决了一个问题，并且以后可能再遇到，写成案例：write_page（kind=case，page=cases/<主题>，写现象、怎么判断的、原因、解法、适用条件，引用材料），再 remember 一条 experience 记忆指向这页；只是普通待办就不用。" : ""}`;
    },
  });
}

/**
 * The item's flow as read_item gives it: the running flow whole; with none running, only the names of the
 * flows that would suit it (their definitions are list_flows', and were most of a read_item).
 */
function flowForAgent(v: Awaited<ReturnType<typeof import("../../loops/flows/engine.ts").flowView>>) {
  if (!v.flow) return v.suits.length ? { running: null, suits: v.suits.map((d) => ({ id: d.id, name: d.name })), more: "没有进行中的流程；某个流程的阶段和说明用 list_flows(item) 看" } : null;
  const { suits: _, log, ...running } = v;
  // The log comes newest first; a long-running flow's whole log was most of a read_item.
  return { ...running, log: log.slice(0, FLOW_LOG_SHOWN), ...(log.length > FLOW_LOG_SHOWN ? { earlierLog: log.length - FLOW_LOG_SHOWN } : {}) };
}

const FLOW_LOG_SHOWN = 15;

const EVENTS_SHOWN = 40;

/** The newest events of an item's timeline (before `before`, an event id, when paging back), and how many are older. */
async function itemTimeline(ctx: ToolContext, recent: ItemEvent[], earlier: number) {
  const { app } = ctx;
  // Each entry's citations as they read now (sources/cite-anchors.ts); one whose citation changed or went says how to read it as cited.
  const shown = await seqMap(recent, async ({ syncKey, ...e }) => {
    if (!syncKey || !(e.text.includes("src:") || e.sourceRefs.some((r) => r.includes("src:")))) return e;
    const holder = `item-event:${syncKey}`;
    const text = await citeText(app, holder, e.text, { footer: false }), sourceRefs = await seqMap(e.sourceRefs, (r) => citeText(app, holder, r, { footer: false }));
    const flagged = [text, ...sourceRefs].some((t) => /（材料已[改删]）/.test(t)) && !/（材料已[改删]）/.test([e.text, ...e.sourceRefs].join("\n"));
    return { ...e, text, sourceRefs, ...(flagged ? { asCited: holder } : {}) };
  });
  return { events: shown, ...(shown.some((e) => "asCited" in e) ? { citeNote: "时间线里标“材料已改 / 材料已删”的引用，引用时的内容用 read_source 读：source 填那个材料 id，as_cited 填那条的 asCited" } : {}),...(earlier ? { earlierEvents: { count: earlier, before: shown[0].id } } : {}) };
}

export function registerReadItemTool() {
  def({
    name: "read_item",
    write: false,
    description: "读取一件事项的全貌：完整字段、当前来源、时间线（最近 40 条，更早的用 events_before 往前翻）、材料、工作文件，以及它在哪些会话和群里进行（places：每处最近的一句话或摘要）、正在为它跑的运行（runs）、它的上层（parent）和挂在下面的事项（children）；工作线另有“现在”（now）和还没定的下一步（next）；最近 24 小时为它告诉过本人的（told：时间、标题、要点、本人的反应）。纠正前先读。跨空间发现仍只读。",
    schema: z.object({ item_id: z.string({ error: "请用 item_id 填 list_items 或 search 返回的事项 id" }).describe("事项 id 或 omem:// 的 lines 链接"),
      pick: itemSelection.optional().describe("只读指定字段和依据。kind=items 查事项，flows 查本轮阶段和指派，key 填阶段编号"),
      events_before: z.number().int().positive().optional().describe("往前翻时间线：只看 id 小于它的那些（填上次返回的 earlierEvents.before）") }),
    handler: async (ctx, a) => {
      const readers = readersFor(ctx), member = readers[1];
      const { recordTarget, recordGuest, visibleRecords } = await import("../../context/search/objects/records.ts");
      const target = await recordTarget(ctx, a.item_id, "lines");
      const item = await requireItem(ctx.app, target?.type === "line" ? target.id : a.item_id, ctx.userId, "read");
      if (target && (item.kind !== "line" || target.space !== item.spaceId)) throw new HttpError(404, "工作线不可读");
      if (member && !await itemAccess(ctx.app, member, item, "read")) throw new HttpError(404, "事项不存在");
      requireOpenClass("items", item, `读工作线 ${item.id}`);
      const discovery = await itemToolScope(ctx, ctx.itemDiscoverySpaces === undefined ? ctx.spaces : ctx.itemDiscoverySpaces);
      if (discovery.spaceIds && !discovery.spaceIds.includes(item.spaceId)) throw new HttpError(403, "不能读取该事项");
      const readable = target ? [target.space] : discovery.spaceIds ?? null;
      if (item.kind === "line" && recordGuest(ctx)) {
        // 访客借用宿主身份读共享记录，不能展开宿主的会话、运行、个人提醒等附属内容。
        if (!ctx.spaces?.includes(item.spaceId) || ctx.view || a.pick || a.events_before)
          throw new HttpError(403, "访客只读共享工作线的当前说明");
        const lines = await visibleRecords({ app: ctx.app, readers, spaces: [item.spaceId], guest: true }, "lines");
        const line = lines.find(r => r.key === item.id);
        if (!line) throw new HttpError(404, "工作线不可读");
        return JSON.stringify({ item: { id: line.key, kind: "line", title: line.title, spaceId: line.space,
          detail: line.keywords.find(k => k.field === "usage")?.text, status: item.status, updatedAt: item.updatedAt } });
      }
      if (a.pick) {
        if (a.events_before) throw new HttpError(400, "按字段查证和翻时间线请分开调用");
        return itemFields(ctx, item.id, readable, a.pick);
      }
      const also = member ? { member, spaces: readable, ownerId: item.userId } : undefined;
      const { listWorkFiles } = await import("../../context/sources/work.ts");
      const files = (await listWorkFiles(ctx.app, { item: item.id, spaces: readable, userId: readers })).map((f) => ({ id: `src:${f.id}`, path: f.uri, title: f.title, updatedAt: f.updatedAt, expiresAt: f.expiresAt, lines: f.lines }));
      const { materialViews } = await import("../../context/items/work/materials.ts");
      const materials = (await materialViews(ctx.app, item.id, ctx.userId, also)).filter(m => !readable || (m.spaceId && readable.includes(m.spaceId))).map((m) => ({ id: m.id, kind: m.kind, ref: m.kind === "source" ? `src:${m.ref}` : m.ref, title: m.title, ...m.meta, hash: undefined, readable: m.readable, ...(m.changed ? { changedSinceAdded: true } : {}), ...(m.missing ? { missing: true } : {}) }));
      // Where the work goes on and what is running for it (items/places.ts).
      const { itemPlaces, itemRuns } = await import("../../context/items/members/places.ts");
      const places = (!also && item.userId === ctx.userId ? await itemPlaces(ctx.app, item.id, ctx.userId) : []).map(({ link: _, spaceId: __, ...p }) => ({ ...p, ref: p.kind === "source" ? `src:${p.ref}` : p.ref }));
      const runs = (await itemRuns(ctx.app, item.id, ctx.userId, item.userId !== ctx.userId, also)).filter((r) => r.id !== ctx.runId);
      // Where it hangs and what hangs under it (items/tree.ts); a line's suggested next steps (items/lines.ts).
      const own = discovery.also ? await itemAudienceFilter(ctx.app, discovery) : await privateFilter(ctx.app, ctx.userId, "items");
      const parent = item.parentId ? await one<{ id: string; title: string; kind: string; status: string }>(ctx.app.db, `select id, title, kind, status from items where id = ? and (? is null or space_id in (select value from json_each(?))) and ${own.sql}`, item.parentId, readable && JSON.stringify(readable), readable && JSON.stringify(readable), ...own.params) ?? null : null;
      const children = (await all<{ id: string; title: string; kind: string; status: string; due_at: string | null }>(ctx.app.db, `select id, title, kind, status, due_at from items where parent_id = ? and (? is null or space_id in (select value from json_each(?))) and ${own.sql} order by created_at`, item.id, readable && JSON.stringify(readable), readable && JSON.stringify(readable), ...own.params)).map((c) => ({ id: c.id, title: c.title, kind: c.kind, status: c.status, dueAt: c.due_at }));
      const next = await all<{ id: string; text: string; why: string; kind: string; status: string; created_at: string }>(ctx.app.db, "select id, text, why, kind, status, created_at from item_next where item_id = ? and status in ('open','doing') order by created_at desc limit 10", item.id);
      // What the owner was already told about it lately, and how they took it (owner-now.ts): for a run about to tell them more.
      const told = !also && item.userId === ctx.userId && item.userId === OWNER ? (await (await import("../../loops/chat/owner-now.ts")).toldOwner(ctx.app, [item.id])).map((t) => ({ at: t.at, title: t.title, gist: t.gist, reaction: t.reaction })) : [];
      const tier = await itemTier(ctx.app, item);
      // Said here so nobody has to look for proposals that are mostly not there (list_item_proposals).
      const waiting = also ? 0 : (await one<{ n: number }>(ctx.app.db, "select count(*) n from item_update_proposals where user_id = ? and status = 'pending' and item_id = ?", ctx.userId, item.id))!.n;
      const flow = contextActive("flows") && await seqEvery(readers, user => can(ctx.app, user, "flows.view", item.spaceId))
        ? flowForAgent(await (await import("../../loops/flows/engine.ts")).flowView(ctx.app, item.id)) : null;
      const commitments = item.userId !== ctx.userId || also || !await privateItemTurn(ctx) ? undefined :
        await (await import("../../context/items/commitments/store.ts")).commitmentView(ctx.app, item, ctx.userId);
      const summary = {
        ...(commitments && { commitments }), item: also ? { ...item, parentId: parent?.id ?? null } : item,
        ...(waiting ? { toCheck: `有 ${waiting} 条别处来的进展等你核对，用 list_item_proposals 看` } : {}),
        ...(tier ? { tier: { ...tier.current, options: tier.options.map((o) => `${o.id}=${o.label}`) } } : {}),
        ...(parent ? { parent } : {}), ...(children.length ? { children } : {}),
        ...(next.length ? { next } : {}), ...(told.length ? { told } : {}), flow,
      };
      const related = { ...(places.length ? { places } : {}), ...(runs.length ? { runs } : {}), ...(materials.length ? { materials } : {}), ...(files.length ? { files } : {}) };
      const events = (await itemEvents(ctx.app, item.id)).filter(e => !a.events_before || e.id < a.events_before);
      const recent = events.slice(-EVENTS_SHOWN);
      // A watch accepts both bare material ids and source references. Keep the caller's spelling.
      const watched = also && Array.isArray(item.watch?.sources) ? item.watch.sources.filter(s => typeof s === "string") : [];
      const watchRefs = watched.map(s => s.startsWith("src:") ? s : "src:" + s);
      const visible = await itemReferences(ctx, [summary, related], recent, [...item.sourceRefs, ...watchRefs]);
      const shown = visible.clean(summary);
      if (also) {
        shown.item.sourceRefs = visible.refs(item.sourceRefs);
        if (shown.item.watch?.sources) {
          const allowed = new Set(visible.refs(watchRefs));
          shown.item.watch.sources = watched.filter((_, i) => allowed.has(watchRefs[i]));
        }
      }
      return JSON.stringify({ ...shown, ...await itemTimeline(ctx, recent.map(visible.event), events.length - recent.length), ...visible.clean(related) });
    },
  });
}
