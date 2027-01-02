import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import {
  PERSON_ROLES, type Writer as FindingWriter, type Finding, RECORDED_KINDS, recordFinding, listFindings,
  findingChain, currentFinding, requireReadBefore, reviseFinding,
} from "../../../context/sources/findings.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { itemScope } from "../../../context/items/access.ts";
import { truncate, localStamp, HttpError } from "../../../core/util.ts";
import { routeItemProgress } from "../../../context/items/tools/proposals.ts";
import { findItem } from "../../../context/items/store.ts";
import { one } from "../../../core/db.ts";
import { def } from "../../../kernel/tools/registry.ts";
import { requireContextOpen } from "../../../kernel/modules/context-classes.ts";
import { writeSpace } from "../../../kernel/tools/scope.ts";
import { renderCitedRows } from "../../../context/sources/tools/resolve.ts";
import { CHAT_ASPECTS, CHAT_KIND_CODES, PERSON_ASPECTS, currentFact, retractProfileFact, writeProfileFact, readProfile, canonicalSubject } from "../../../context/sources/profiles.ts";

// ------------------------------------------------------------------ 整理结果与画像 (docs/v2/context/source-findings.md)

const findingPerson = z.object({ id: z.string().trim().min(1).describe("飞书 open_id"), name: z.string().optional().describe("名字；宿主按 open_id 查得到就用查到的"), role: z.enum(PERSON_ROLES).describe("driver 推进的 / asker 提出的 / decider 拍板的 / helper 处理的") });

const lineRefs = z.array(z.string()).min(1).max(20).describe("引用，src:<材料id>#L起-L止，至少一条");

/** Who writes, as sources/findings.ts records it: the run's profile or role, or the person. */
async function findingWriter(ctx: ToolContext): Promise<FindingWriter> {
  const userId = ctx.userId;
  return {
    userId, runId: ctx.runId, by: ctx.actor === "user" ? `user:${userId}` : (ctx.spec ?? ctx.role ?? ctx.agentProfile ?? "agent"), scope: ctx.spaces,
    itemScope: (await itemScope(ctx.app, userId, ctx.itemDiscoverySpaces === undefined ? ctx.spaces : ctx.itemDiscoverySpaces)).spaceIds ?? null,
  };
}

const findingLine = (f: Finding, tz: string) => {
  const extra = [f.topic ? `话题「${f.topic}」` : "", f.itemId ? `事项 ${f.itemId}${f.itemTitle ? `「${truncate(f.itemTitle, 40)}」` : ""}` : "", f.people.length ? `人：${f.people.map((p) => `${p.name || p.id}（${p.role}）`).join("、")}` : ""].filter(Boolean).join("；");
  return `- ${f.id} [${f.kind}] ${f.summary}${extra ? `（${extra}）` : ""}\n  ${f.refs.join(" ")} · ${localStamp(f.createdAt, tz)} · ${f.by}${f.revises ? ` · 修订自 ${f.revises}` : ""}`;
};

/** Progress of a finding onto its item's timeline, as propose_item_update does it; what happened, in words. */
async function findingToItem(ctx: ToolContext, itemId: string, kind: string, summary: string, refs: string[]) {
  if (kind === "info") return "背景信息不记到事项时间线";
  if (kind === "definition") return "数据口径不记到事项时间线（进口径整理）";
  try {
    const r = await routeItemProgress(ctx, itemId, summary, refs);
    return r.outcome === "duplicate" ? `这条进展之前已记到 ${r.item.id}（${r.id}）` : r.outcome === "apply" ? `已记到 ${r.item.id} 的时间线（${r.id}）` : r.outcome === "reject" ? `${r.item.id} 已经结束，没有并入（${r.id}）` : `成员的事项，作为提案 ${r.id} 等复核`;
  } catch (e) {
    return `没有记到事项时间线：${(e as Error).message}`;
  }
}

/** A finding said the whole chat is about its item: the chat goes among the item's materials (loops/flows/follow/places.ts). */
async function wholeChatToItem(ctx: ToolContext, findingId: string, itemId: string | undefined) {
  if (!itemId) return "whole_chat 要和 item_id 一起用，没有挂群";
  const userId = ctx.userId;
  const item = await findItem(ctx.app, itemId);
  const readable = (await itemScope(ctx.app, userId, ctx.itemDiscoverySpaces === undefined ? ctx.spaces : ctx.itemDiscoverySpaces)).spaceIds ?? null;
  if (!item || item.userId !== userId || (readable && !readable.includes(item.spaceId))) return "没有挂群：不能发现该事项";
  const row = await one<{ chat_id: string | null; refs: string }>(ctx.app.db, "select chat_id, refs from source_findings where id = ?", findingId);
  if (!row?.chat_id) return "引用的不是群聊，没有挂群";
  const { linkChatFromFinding } = await import("../follow/places.ts");
  const r = await linkChatFromFinding(ctx.app, { findingId, itemId, chatId: row.chat_id, userId, runId: ctx.runId, refs: JSON.parse(row.refs) as string[] });
  return r.linked ? r.why : `没有挂群：${r.why}`;
}

export function registerFindingTools() {
  def({
    name: "record_findings",
    description: "交这批材料的整理结果，一次可交多条。一条 = 一份材料的几行说明了一件事：kind（progress 进展、decision 决定、deadline 改期、blocker 阻塞、result 结果、ask 有人要本人做或答、owner_reply 本人回复或办了、info 背景）、一句话 summary（像事项时间线上的一个节点）、refs 引用、可选 item_id（对上已有事项时；对不上也照样记）、topic（在谈的话题短语，和群画像的话题对得上）、people（相关的人和他在这件事里的角色）。群和话题由宿主从引用的行推出来。带 item_id 且是本人的开着的事项时，宿主把 summary 记到事项时间线（同 propose_item_update，相同的不重复记）。整个群都在谈这件事（为它建的临时群、它的项目群）时再带 whole_chat，宿主把这个群挂进事项材料并开始跟进；公开讨论群、值班群不带，只记这几行。返回每条的 id 和处理结果。",
    write: true,
    schema: z.object({
      findings: z.array(z.object({
        kind: z.enum(RECORDED_KINDS),
        summary: z.string().trim().min(1).max(300),
        refs: lineRefs,
        item_id: z.string().trim().min(1).optional(),
        topic: z.string().trim().max(60).optional(),
        people: z.array(findingPerson).max(20).optional(),
        whole_chat: z.boolean().optional().describe("和 item_id 一起用：整个群都在谈这件事（单事临时群、为它建的项目群），宿主把群挂进事项材料"),
      })).min(1).max(50),
    }),
    handler: async (ctx, a) => {
      await writeSpace(ctx);
      const w = await findingWriter(ctx);
      const out: string[] = [];
      for (const [i, f] of a.findings.entries()) {
        try {
          const id = await recordFinding(ctx.app, { kind: f.kind, summary: f.summary, refs: f.refs, itemId: f.item_id ?? null, topic: f.topic ?? null, people: f.people ?? [] }, w);
          const notes = f.item_id ? [await findingToItem(ctx, f.item_id, f.kind, f.summary, f.refs)] : [];
          if (f.whole_chat) notes.push(await wholeChatToItem(ctx, id, f.item_id));
          out.push(`${i + 1}. ${id} 已记下${notes.length ? `；${notes.join("；")}` : ""}`);
        } catch (e) {
          out.push(`${i + 1}. 没有记：${(e as Error).message}`);
        }
      }
      return out.join("\n");
    },
  });

  def({
    name: "read_findings",
    write: false,
    description: "读整理结果：按事项（item_id）、材料（source）或群（chat_id）读，可按时间（since / before）截取，新的在前。每条带引用；对结论有疑问时用 read_source 回到材料，确认有误用 revise_source_finding 修订。只返回你能看到全部引用材料的、没有作废的；include_revised 时附上每条之前的版本。",
    schema: z.object({
      item_id: z.string().optional(), source: z.string().optional(), chat_id: z.string().optional(),
      since: z.string().optional().describe("ISO 时间，只要这之后记的"), before: z.string().optional().describe("ISO 时间，只要这之前记的（翻页）"),
      limit: z.number().int().min(1).max(200).optional(), include_revised: z.boolean().optional(),
    }),
    handler: async (ctx, a) => {
      if (!a.item_id && !a.source && !a.chat_id) throw new HttpError(400, "给 item_id、source 或 chat_id 之一");
      const readers = readersFor(ctx);
      const list = await listFindings(ctx.app, readers, { item: a.item_id, source: a.source?.replace(/^src:/, "").replace(/#.*$/, ""), chat: a.chat_id, since: a.since, before: a.before, limit: a.limit ?? 50, scope: ctx.spaces });
      if (!list.length) return "没有整理结果（或你看不到它们引用的材料）。";
      const rows = await seqMap(list, async (f) => {
        // Revising a finding can replace a private source with a public one. Its former id and
        // the explanation of that change belong with the former version.
        const chain = f.revises && (a.include_revised || readers.length > 1) ? await findingChain(ctx.app, f.id, readers, ctx.spaces) : [];
        const shown = (id: string | null) => readers.length === 1 || !id || chain.some(x => x.id === id);
        const current = shown(f.revises) ? f : { ...f, revises: null };
        const row = { holder: `sf:${f.id}`, text: findingLine(current, ctx.app.config.timezone) };
        if (!a.include_revised || !f.revises) return row;
        const reason = current.revises && chain.find((x) => x.id === f.id)?.reason;
        const older = chain.filter((x) => x.id !== f.id && x.createdAt <= f.createdAt);
        if (readers.length > 1 && !older.length) return row;
        const history = `${reason ? `\n  修订依据：${reason}` : ""}\n  之前的版本：\n${older.map((x) => `    · ${x.id} [${x.kind}] ${x.summary}（${x.by}${x.reason && shown(x.revises) ? `；当时的修订依据：${x.reason}` : ""}）`).join("\n")}`;
        return { ...row, history };
      });
      return renderCitedRows(ctx, rows);
    },
  });

  def({
    name: "revise_source_finding",
    description: "读过材料后修订一条整理结果：改 kind / item_id（传 null 去掉关联）/ summary / refs / topic，或用 wrong 标为误判。必须写 reason（依据）；本次运行要先用 read_source 读过这条引用的行（新给的引用也要读过），不能凭整理结果改整理结果。旧的保留在修订链里。改了事项关联时，宿主照 record_findings 的做法把它记到新事项的时间线。",
    write: true,
    schema: z.object({
      finding_id: z.string(),
      kind: z.enum(RECORDED_KINDS).optional(),
      item_id: z.string().trim().min(1).nullable().optional(),
      summary: z.string().trim().min(1).max(300).optional(),
      refs: lineRefs.optional(),
      topic: z.string().trim().max(60).nullable().optional(),
      wrong: z.boolean().optional().describe("这条整理整个是误判"),
      reason: z.string().trim().min(1).max(500).describe("依据：读材料看到了什么"),
    }),
    handler: async (ctx, a) => {
      await writeSpace(ctx);
      const w = await findingWriter(ctx);
      const old = await currentFinding(ctx.app, a.finding_id, w.userId, ctx.spaces);
      await requireReadBefore(ctx.app, ctx.runId, w.userId, JSON.parse(old.refs) as string[], a.refs ?? []);
      const id = await reviseFinding(ctx.app, old.id, { retract: a.wrong, reason: a.reason, patch: { kind: a.kind, summary: a.summary, refs: a.refs, itemId: a.item_id, topic: a.topic } }, w);
      if (a.wrong) return `已把 ${old.id} 标为误判（${id}），之后不再给别的运行`;
      const itemId = a.item_id === undefined ? old.item_id : a.item_id;
      const itemNote = itemId && itemId !== old.item_id ? `；${await findingToItem(ctx, itemId, a.kind ?? old.kind, a.summary ?? old.summary, a.refs ?? (JSON.parse(old.refs) as string[]))}` : "";
      return `已修订：${old.id} → ${id}${itemNote}`;
    },
  });

  def({
    name: "update_profile",
    description: "新增或修订一条群或人的画像事实。subject：chat:<群 id> 或 person:<open_id / 邮箱>（任务里列出的 person:<…> 照抄；宿主认不出的人会拒绝）。aspect：群 purpose 用途、kind 类型（单事临时群 / 项目群 / 值班工单群 / 公开讨论群 / 通知群）、topic 最近在谈的事、driver 某话题谁在推；人 role 角色和团队、works_on 在做什么、key_in 在哪个群或话题里是关键人物。topic / driver / key_in 要写 topic（话题短语）；works_on 对得上本人的事项或工作线时带 item_id，key_in 可带普通事项的 item_id，事项结束后这条就算过去的事。text 一句话，refs 至少一条引用：群的要引这个群的消息，人的要引他说的话、@ 他或点到他名字的行。同一条事实再说一遍可补引用和类型代码；同一方面已经有一条（群的用途和类型、人的角色、同一话题或同一事项）时说法变了要带 revises（旧事实 id）和 reason 修订，宿主不收并排的第二条。修订时引用的行要在本次运行里先 read_source 读过；retract 标那条有误。怎么和某人打交道不写这里，写本人的人物卡。",
    write: true,
    schema: z.object({
      subject: z.string().trim().min(1),
      aspect: z.enum([...CHAT_ASPECTS, ...PERSON_ASPECTS]),
      kind_code: z.enum(CHAT_KIND_CODES).optional().describe("kind 用的群类型代码。temporary 单事临时群，project 项目群，duty 值班工单群，public 公开讨论群，notice 通知群"),
      topic: z.string().trim().max(60).optional(),
      text: z.string().trim().min(1).max(300),
      refs: lineRefs,
      item_id: z.string().trim().min(1).nullable().optional().describe("works_on 对应的事项或工作线 id，key_in 对应的普通事项 id，修订时传 null 去掉"),
      revises: z.string().optional(),
      retract: z.boolean().optional().describe("和 revises 一起用：那条事实有误，不再给别的运行"),
      reason: z.string().trim().max(500).optional(),
    }),
    handler: async (ctx, a) => {
      // Profiles of people and groups are the people kind (src/context/sources/context.ts): not written while it is off.
      requireContextOpen("people", "写画像");
      await writeSpace(ctx);
      const w = await findingWriter(ctx);
      if ((a.revises || a.retract) && !a.reason) throw new HttpError(400, "修订或标有误要写 reason（依据）");
      if (a.retract) {
        if (!a.revises) throw new HttpError(400, "retract 要和 revises（那条事实的 id）一起用");
        const old = await currentFact(ctx.app, a.revises, w.userId, ctx.spaces);
        await requireReadBefore(ctx.app, ctx.runId, w.userId, JSON.parse(old.refs) as string[]);
        return `已把 ${old.id} 标为有误（${await retractProfileFact(ctx.app, old.id, a.reason!, w)}）`;
      }
      if (a.revises) await requireReadBefore(ctx.app, ctx.runId, w.userId, [], a.refs);
      const r = await writeProfileFact(ctx.app, { subject: a.subject, aspect: a.aspect, kindCode: a.kind_code, topic: a.topic ?? null, text: a.text, refs: a.refs, itemId: a.item_id, revises: a.revises ?? null, reason: a.reason ?? null }, w);
      return r.action === "merged" ? `这条事实已有（${r.id}，${r.subject}），补上了引用` : r.action === "revised" ? `已修订 ${a.revises} → ${r.id}（${r.subject}）` : `已记下 ${r.id}（${r.subject}）`;
    },
  });

  def({
    name: "read_profile",
    write: false,
    description: "读群或人的画像：subject 写 omem:// 的 profiles 链接（只读该空间有效事实），或 chat:<群 id> 或 person:<open_id / 邮箱 / 人物卡页面 people/…>。只给你能看到全部引用材料的事实。过期的默认不给（include_stale 时带上并标出）：最近在谈的事两周、人在做的事三周、谁在推和关键人物一个月没有新引用，或在做的事指向的事项已经结束。",
    schema: z.object({ subject: z.string().trim().min(1), include_stale: z.boolean().optional() }),
    handler: async (ctx, a) => {
      requireContextOpen("people", "读画像");
      const { recordTarget, recordGuest, visibleRecords } = await import("../../../context/shared/addresses/records.ts");
      const target = await recordTarget(ctx, a.subject, "profiles");
      if (target || recordGuest(ctx)) {
        if (ctx.view || a.include_stale) throw new HttpError(400, "画像链接和访客只读当前有效事实");
        const subject = target ? undefined : (await canonicalSubject(ctx.app, a.subject)).subject;
        const profiles = target?.type === "profile" ? [target]
          : (await visibleRecords({ app: ctx.app, readers: readersFor(ctx), spaces: ctx.spaces ?? [], guest: true }, "profiles"))
            .filter(r => r.key === a.subject || r.key === subject);
        if (!profiles.length) throw new HttpError(404, "画像不存在或当前不可读");
        // 这些依据已经换成当前行号，不能再按历史位置搬一次。
        return profiles.map(r => ["「" + r.title + "」〔" + r.space + "〕", ...r.facts.map(f =>
          `- ${f.id} [${f.aspect}${f.topic ? "：" + f.topic : ""}] ${f.text}\n  ${f.refs.join(" ")} · 更新于 ${f.updatedAt.slice(0, 10)}`)].join("\n")).join("\n");
      }
      const p = await readProfile(ctx.app, readersFor(ctx), a.subject, { includeStale: a.include_stale, scope: ctx.spaces });
      const head = `${p.subject}${p.name ? `「${p.name}」` : ""}`;
      const rows = p.facts.map(f => ({
        holder: `pf:${f.id}`,
        text: `- ${f.id} [${f.aspect}${f.topic ? `：${f.topic}` : ""}] ${f.text}${f.itemId ? `（事项 ${f.itemId}）` : ""}${f.stale ? "（过期）" : ""}\n  ${f.refs.join(" ")} · 更新于 ${f.updatedAt.slice(0, 10)} · ${f.by}`,
      }));
      return renderCitedRows(ctx, rows, rows.length ? head : `${head}：还没有你能看到的画像事实。`);
    },
  });
}
