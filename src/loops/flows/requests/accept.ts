import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, dbTurn, withinTx } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, json, newId, stableJson, webLink } from "../../../core/util.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { isSharedSpace } from "../../../context/items/members/people.ts";
import { addItemEvent, getItem, upsertItem, type Item } from "../../../context/items/store.ts";
import { acceptTier, judgeTier } from "../../../context/items/tracking/classify.ts";
import type { Tier } from "../../../context/items/tracking/schema.ts";
import { startBreakdown } from "../../../context/items/tracking/breakdown/start.ts";
import { upgrade } from "../../../context/items/tracking/plan/upgrade.ts";
import { tiersOf } from "../../../context/items/tracking/tiers.ts";
import { registerAskWithdrawal } from "../../../kernel/asks/handlers.ts";
import { createAsk, lapseAsk, registerAskHandler, setAskResult, type Ask } from "../../../kernel/asks/asks.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import type { UiField } from "../../../kernel/asks/ui-blocks.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { readFlow } from "../definitions.ts";
import { usablePerson } from "../people.ts";
import { creatable, loginGap, needLogin } from "../plugins/object-create.ts";
import { aiPrint, flowWords, reviewScope } from "../team/consent.ts";
import { stagesFor } from "../team/stages.ts";
import { composeDetail, DAY, draftTicket, dueAtOf, readTicket, ticketFields, ticketLines, type Facts, type Ticket } from "./draft.ts";
import type { PmoPermit } from "../../../context/items/tracking/pmo.ts";
import { requirePmo } from "../../../context/items/tracking/pmo.ts";
import { bindRequest, requireRequest } from "./policy.ts";
import { agreeTickets, queueTickets } from "./tickets.ts";

/**
 * 从一句话受理一件需求（docs/v2/loops/team-tracking.md 3.2）。助手把话整理好交进来，宿主查重、定级、起草单子，发一张受理卡；
 * 点头之前什么都不建。整件事都在卡片的 context 里，点了头才在同一个事务里建事项、记下同意的单子、排运行去做。
 */
const ASK = "request-accept";
const YES = "照这样办", NO = "不用了";
const DAYS = 3;
type Picked = { id: string; by: string };
/**
 * `agreed`：已经点过头的人。`ref`：他当初那句话，`msg:<id>`。发卡时记下的：`print` 是那份流程里 AI 的步骤（team/consent.ts），
 * `shown` 是走哪份流程、谁点头、建哪几张单和每个字段。点头时对不上，就是他没看过的内容，要重新发。
 */
type Pending = { pmo: PmoPermit; chain: string; facts: Facts; tier: Picked; tickets: Ticket[]; agreed: string[]; ref: string | null; print?: string; review?: string; shown?: string };

const tierIn = async (app: App, p: Pending): Promise<Tier> => {
  const tier = (await tiersOf(app, p.facts.spaceId)).tiers.find((t) => t.id === p.tier.id);
  if (!tier) throw new HttpError(409, "这个级别已经不在清单里了，让他重新说一遍");
  return tier;
};
/** 谁要点头，按先后；`owner` 只问负责人时，单子也用负责人的登录建。 */
const nodders = (tier: Tier, f: Facts) => [...new Set(tier.confirm === "requester" ? [f.requesterId!] : tier.confirm === "owner" ? [f.ownerId] : [f.requesterId!, f.ownerId])];
const creatorOf = (tier: Tier, f: Facts) => nodders(tier, f)[0];
const drafts = (app: App, tier: Tier, p: Pending) => seqFlatMap(tier.create, async (kind) => {
  const def = creatable(kind);
  return def ? [{ def, draft: await draftTicket(app, def, p.facts, null, p.tickets.find((t) => t.kind === kind)) }] : [];
});

const shownOf = (tier: Tier, list: Awaited<ReturnType<typeof drafts>>) => stableJson({ flow: tier.flow, confirm: tier.confirm, tickets: list.map(({ draft }) => draft) });

export type RequestInput = { pmo: PmoPermit; title: string; detail: string; done: string; owner?: string; due?: string; tier?: string; spaceId: string; userId: string; ref: string | null; another?: boolean };

/** 同一个空间里同标题的、或者同一段话已经受理过的。 */
export async function same(app: App, input: Pick<RequestInput, "pmo" | "spaceId" | "userId" | "ref" | "title" | "another">): Promise<string | null> {
  const asked = (await all<{ id: string; user_id: string; context: string }>(app.db, "select id,user_id,context from asks where status='pending' and context like ?", `%"handler":"${ASK}"%`))
    .map((a) => ({ ...a, p: (JSON.parse(a.context) as { pending: Pending }).pending }))
    .find(({ p }) => p.pmo?.revision === input.pmo.revision && p.facts.spaceId === input.spaceId && (p.facts.title.trim() === input.title || !input.another && !!input.ref && p.ref === input.ref));
  if (asked && asked.user_id !== input.userId && asked.p.facts.requesterId !== input.userId) return "已有相同范围的受理在确认，请发起人核实进度";
  if (asked) return asked.user_id === input.userId
    ? `「${asked.p.facts.title}」的受理卡已经发了，等他自己点：${webLink(app, `#/ui/${asked.id}`)}`
    : `「${asked.p.facts.title}」正在等${await nameForOthers(app, asked.user_id)}确认，提出人可以在原会话撤回`;
  const item = await one<{ id: string }>(app.db, `select id from items where space_id=? and (trim(title)=? and status not in ('done','cancelled','expired','candidate')
    or source_refs like ?) order by created_at desc limit 1`, input.spaceId, input.title, input.ref && !input.another ? `%"${input.ref}"%` : "");
  if (!item) return null;
  const it = await getItem(app, item.id), sees = await itemAccess(app, input.userId, it, "read");
  if (!sees) return "当前范围内无法核实是否重复，请发起人确认";
  return `「${it.title}」已经有了，归${await nameForOthers(app, it.userId)}，现在是 ${it.status}：${webLink(app, `#/items/${encodeURIComponent(it.id)}`)}`;
}

/** 受理一件需求：返回给助手的话。发了卡、已经有一样的、还要问他什么，都写在里面。 */
export async function proposeRequest(app: App, raw: RequestInput, check: () => Promise<void>): Promise<string> {
  await requirePmo(app, raw.spaceId, raw.pmo);
  if (!await can(app, raw.userId, "items.edit", raw.spaceId)) throw new HttpError(403, "不能在目标空间受理需求");
  const input = { ...raw, title: raw.title.trim() };
  const dup = await same(app, input);
  if (dup) return `没有发新的受理卡：${dup}。把这一张告诉他；他说的确实是另一件，就换个能区分的标题${input.another ? "" : "、带 another: true"}再调一次。`;
  const owner = input.owner ? (await usablePerson(app, input.owner)).id : input.userId;
  if (!await can(app, owner, "space.read", input.spaceId)) throw new HttpError(400, `${await nameForOthers(app, owner)}进不去「${(await getSpace(app, input.spaceId)).name}」，不能交给他做`);
  if (input.due && !DAY.test(input.due)) throw new HttpError(400, "due 写成 2026-12-30 这样");
  const facts: Facts = { title: input.title, detail: input.detail.trim(), done: input.done.trim(), due: input.due ?? null, ownerId: owner, requesterId: input.userId, spaceId: input.spaceId };
  const { tiers } = await tiersOf(app, input.spaceId);
  let tier: Picked;
  if (input.tier) {
    if (!tiers.some((t) => t.id === input.tier)) throw new HttpError(400, `没有级别 ${input.tier}，可选：${tiers.map((t) => `${t.id}（${t.label}）`).join("、")}`);
    tier = { id: input.tier, by: `person:${input.userId}` };
  } else {
    // 还没有事项：判断只看这几样，编号留空就没有别的材料。
    const at = new Date().toISOString();
    const found = await judgeTier(app, { id: "", spaceId: facts.spaceId, kind: "todo", title: facts.title, detail: composeDetail(facts), status: "open", priority: 2, dueAt: null, remindAt: null, waitingOn: null, watch: null, sourceRefs: [], createdAt: at, updatedAt: at, closedAt: null, userId: owner, parentId: null, now: null, phase: null, phaseSince: null, watchUntil: null } satisfies Item);
    if (typeof found === "string") return `还没有发受理卡：拿不准这件需求算哪一级。用 ask_user 问他一次（算在三个问题里），选项是 ${tiers.map((t) => `${t.label}：${t.hint}`).join("；")}；他选了以后带上 tier（${tiers.map((t) => `${t.id}=${t.label}`).join("、")}）再调一次。`;
    tier = { id: found.tier, by: found.by };
  }
  const ask = await sendCard(app, { pmo: input.pmo, chain: newId("rq"), facts, tier, tickets: [], agreed: [], ref: input.ref }, async () => {
    await check();
    if (await same(app, input)) throw new HttpError(409, "已有相同的受理，请核对现有记录");
  }), his = ask.userId === input.userId;
  return `受理卡已经发给${his ? "他" : await nameForOthers(app, ask.userId)}（${ask.id}），上面写了级别、流程和会建哪几张单。告诉他${his ? "点一次头就开始" : `要${await nameForOthers(app, ask.userId)}点头才开始`}，${DAYS} 天没人点就作废；点之前什么都不会建，不要替他建事项或单子，也不用等。`;
}

/** 发给下一个要点头的人。第一张能改字段；后面的人只答行不行，要改就重提。 */
async function sendCard(app: App, p: Pending, beforeFirst?: () => Promise<void>): Promise<Ask> {
  const tier = await tierIn(app, p), who = nodders(tier, p.facts).find((id) => !p.agreed.includes(id))!, creator = creatorOf(tier, p.facts);
  await requireRequest(app, p.facts, p.pmo, tier.create.length > 0);
  const { tiers } = await tiersOf(app, p.facts.spaceId), list = await drafts(app, tier, p), first = !p.agreed.length;
  // 流程算做的人开始的：他点了头就不再另问，所以会用他的身份做什么也写在卡上。
  const flow = await readFlow(app, tier.flow), stages = stagesFor(flow.stages, tier.id), steps = stages.map((s) => s.name).join(" → ");
  const split = await splits(app, tier, p.facts.spaceId), mine = creator === who ? "你自己" : await nameForOthers(app, creator);
  const f = p.facts, name = async (id: string) => id === who ? "你" : await nameForOthers(app, id);
  // 要用他的登录而他还没连接：先给连接的入口，连好了再点。
  const gaps = creator === who ? (await Promise.all(list.map(({ def }) => dbTurn(() => loginGap(app, def, who))))).filter((g) => !!g) : [];
  const links = [...new Map(gaps.flatMap((g) => g.link ? [[g.link.url, g.link] as const] : [])).values()];
  const unbuilt = tier.create.filter((kind) => !creatable(kind));
  const question = [
    `**目标空间**　${(await getSpace(app, f.spaceId)).name}　**负责人**　${await name(f.ownerId)}`,
    `**需要确认**　${(await seqMap(nodders(tier, f), name)).join("、")}。仅限本次受理、${split ? "拆分建议" : "所列流程"}${list.length ? "和下列建单操作" : "，不代建外部单据"}。`,
    `${first && who === f.requesterId ? "这件需求照下面这样办吗？" : `${await nameForOthers(app, f.requesterId)}提了一件需求，归${await name(f.ownerId)}做，行吗？`}`,
    first ? "" : [`**${f.title}**`, f.detail, `怎么算做完：${f.done}`, f.due ? `截止：${f.due}` : ""].filter(Boolean).join("\n\n"),
    split ? `**级别**：${tier.label}，要拆成几件一起跟。点头以后建一条共同的线，助手去读需求文档和群里的讨论，给${await name(f.ownerId)}一张拆分表；${await name(f.ownerId)}改好、确认了才建下面的几件，每件按自己的级别走流程。`
      : `**级别**：${tier.label}。走流程「${flow.name}」：${steps}\n\n${await flowWords(app, flow, await name(f.ownerId), stages)}`,
    list.length ? `**会替${mine === "你自己" ? "你" : mine}建 ${list.length} 张单，用${mine}的登录**：\n\n${(await seqMap(list, async ({ def, draft }) => `**${def.label}**\n${(await ticketLines(app, def, draft, f)).join("\n")}`)).join("\n\n")}` : "**不替你建外部的单子**",
    [...new Set(gaps.map((g) => g.text))].join("\n\n"),
    unbuilt.length ? `建不了的：${unbuilt.join("、")}（插件没有启用，或者不支持建单）` : "",
    first ? `下面的内容可以直接改，单子跟着改。只建这里列出的单子，别的都会另外问你。${DAYS} 天没点就作废，什么都不建。` : `${DAYS} 天没点就作废，什么都不建。`,
  ].filter(Boolean).join("\n\n");
  const fields: UiField[] = [
    { id: "title", type: "text", label: "标题", required: true, default: f.title },
    { id: "detail", type: "textarea", label: "做什么", required: true, default: f.detail },
    { id: "done", type: "textarea", label: "怎么算做完", required: true, default: f.done },
    { id: "owner", type: "text", label: "谁来做", required: true, default: await nameForOthers(app, f.ownerId), help: "写 omem 里的名字" },
    { id: "due", type: "text", label: "什么时候要", required: false, help: "写成 2026-12-30 这样，可以空着", ...(f.due ? { default: f.due } : {}) },
    { id: "tier", type: "choice", label: "级别", required: true, options: tiers.map((t) => t.label), default: tier.label, help: "改了级别会按新的重发一张" },
    ...list.flatMap(({ def, draft }, i) => ticketFields(def, draft, `t${i}_`, false)),
    { id: "decide", type: "choice", label: "这样办吗", required: true, options: [YES, NO], default: YES },
  ];
  return withinTx(app.db, async () => {
    await requireRequest(app, f, p.pmo, list.length > 0);
    await beforeFirst?.();
    return createAsk(app, {
      runId: null, conversationId: null, userId: who, question, allowText: !first,
      ...(first ? {} : { options: [{ label: YES }, { label: NO }] }),
      ui: { head: { title: first ? "受理一件需求" : "一件需求等你点头", subtitle: f.title }, ...(links.length ? { links } : {}), ...(first ? { fields, submitLabel: "确定" } : {}) },
      context: { handler: ASK, pmo: p.pmo, pending: { ...p, print: aiPrint(flow), review: reviewScope(flow), shown: shownOf(tier, list) }, expiresAt: new Date(Date.now() + DAYS * 86_400_000).toISOString() },
    });
  });
}

registerAskWithdrawal(ASK, async (app, ask, by, conversationId, reason) => withinTx(app.db, async () => {
  const row = await one<{ context: string }>(app.db, "select context from asks where id=?", ask.id);
  const original = json<{ pending?: Pending }>(row?.context, {}).pending;
  if (!original?.chain || original.facts?.requesterId !== by || original.pmo?.conversationId !== conversationId)
    throw new HttpError(403, "只能由提出人在原会话撤回受理卡");
  // The first card may already have been answered. The next approver's pending card belongs to this same request.
  const cards = await all<{ id: string; context: string }>(app.db,
    "select id,context from asks where status='pending' and context like ?", `%"handler":"${ASK}"%`);
  const active = cards.find(r => json<{ pending?: Pending }>(r.context, {}).pending?.chain === original.chain);
  if (!active || !await lapseAsk(app, active.id, "提出人已撤回这件需求")) return "没有待确认的受理卡。已经受理的事项请到事项里处理。";
  await audit(app, by, "request.withdraw", active.id, { spaceId: original.facts.spaceId, reason });
  return "已撤回需求，原受理卡已失效，没有建事项或单据。";
}));

/** 这一级要拆成多件、挂在一条共同的线下。个人空间里没有共同的线，照一件跟。 */
const splits = async (app: App, tier: Tier, spaceId: string) => tier.split === "line" && await isSharedSpace(app, spaceId);

/** 他答完以后走到哪一步。卡上填的不对就抛出原因，卡片留着。 */
type Outcome = { to: "no" } | { to: "again" | "next" | "go"; p: Pending };
async function outcome(app: App, ask: Ask, ctx: Record<string, unknown>): Promise<Outcome> {
  const p = ctx.pending as Pending;
  await requireRequest(app, p.facts, p.pmo, p.tickets.length > 0);
  const agreed = [...p.agreed, ask.userId], tier = await tierIn(app, p), list = await drafts(app, tier, p), same = shownOf(tier, list) === p.shown && reviewScope(await readFlow(app, tier.flow)) === p.review;
  let next: Pending;
  if (p.agreed.length) {
    if (ask.choice !== 0) return { to: "no" };
    if (!same) return { to: "again", p: { ...p, agreed: [] } };
    next = { ...p, agreed };
  } else {
    const v = ask.value as Record<string, string | undefined> | null;
    if (!v) throw new HttpError(400, "在卡片上看好、改好再提交");
    if (v.decide !== YES) return { to: "no" };
    const due = v.due?.trim() || null;
    if (due && !DAY.test(due)) throw new HttpError(400, "“什么时候要”写成 2026-12-30 这样");
    const ownerId = v.owner!.trim() === await nameForOthers(app, p.facts.ownerId) ? p.facts.ownerId : (await usablePerson(app, v.owner!)).id;
    if (!await can(app, ownerId, "space.read", p.facts.spaceId)) throw new HttpError(400, `${v.owner}进不去「${(await getSpace(app, p.facts.spaceId)).name}」，不能交给他做`);
    const facts: Facts = { ...p.facts, title: v.title!, detail: v.detail!, done: v.done!, due, ownerId };
    if (!same) return { to: "again", p: { ...p, facts } };
    const filled = list.map(({ def, draft }, i) => readTicket(def, draft, `t${i}_`, v, false));
    const picked = v.tier === tier.label ? tier : (await tiersOf(app, facts.spaceId)).tiers.find((t) => t.label === v.tier)!;
    if (picked.id !== tier.id) return { to: "again", p: { ...p, facts, tier: { id: picked.id, by: `person:${ask.userId}` }, tickets: filled } };
    const tickets = (await drafts(app, tier, { ...p, facts, tickets: filled })).map(({ def, draft: { kind, values, own, missing } }): Ticket => {
      if (missing.length) throw new HttpError(400, `${def.label}的${missing.map((m) => `「${m.label}」`).join("、")}还没有：${missing.some((m) => m.from === "owner") ? `${v.owner}在那边的账号还没对上，请管理者在团队跟踪的设置里指定，或者换个人` : "在卡片上填好"}`);
      return { kind, values, own };
    });
    next = { ...p, facts, tickets, agreed };
  }
  return { to: nodders(await tierIn(app, next), next.facts).every((id) => agreed.includes(id)) ? "go" : "next", p: next };
}

/** 都点了头：事项、级别、同意的单子和去做的那次运行一起写下。 */
async function accept(app: App, p: Pending, ask: Ask) {
  const { facts: f } = p, tier = await tierIn(app, p), who = await nameForOthers(app, f.requesterId), refs = p.ref ? [p.ref] : [];
  await requireRequest(app, f, p.pmo, p.tickets.length > 0);
  const item = await upsertItem(app, undefined, { spaceId: f.spaceId, userId: f.ownerId, title: f.title, detail: composeDetail(f), dueAt: dueAtOf(app, f.due), sourceRefs: refs, note: `${who}提的需求，点头以后建的` }, "user");
  await addItemEvent(app, item.id, "request", `受理：${who}提的，${(await seqMap(p.agreed, (id) => nameForOthers(app, id))).join("、")}点的头，级别「${tier.label}」`, f.requesterId!, refs);
  await bindRequest(app, item.id, p.pmo);
  await acceptTier(app, item.id, tier.id, p.tier.by);
  const creator = creatorOf(tier, f);
  await agreeTickets(app, item.id, p.tickets, creator, ask.id);
  const kinds = p.tickets.map((t) => t.kind), line = await splits(app, tier, f.spaceId) ? await upgrade(app, item.id, f.ownerId) : null;
  if (!line) await queueTickets(app, item, kinds, creator, { flow: tier.flow, nods: { users: p.agreed, print: p.print!, review: p.review } });
  else if (kinds.length) await queueTickets(app, item, kinds, creator);
  await audit(app, ask.userId, "request.accept", item.id, { ask: ask.id, requester: f.requesterId, agreed: p.agreed, tier: tier.id, tickets: p.tickets, creator });
  if (!line) return `受理了：[${item.title}](${webLink(app, `#/items/${encodeURIComponent(item.id)}`)})`;
  return `受理了：[${item.title}](${webLink(app, `#/work/${encodeURIComponent(line.id)}`)})。${await splitNow(app, line)}`;
}
/** 让助手去拆，返回写在卡上的话。 */
async function splitNow(app: App, line: Item) {
  try { await startBreakdown(app, line); return `助手去读材料拆成几件了，拆好请${await nameForOthers(app, line.userId)}确认`; }
  catch (e) { return `助手没能去拆：${(e as Error).message}。在线页上可以再点“拆成多件”`; }
}

registerAskHandler(ASK, async (app, ask, ctx) => {
  const r = await outcome(app, ask, ctx), { facts } = ctx.pending as Pending;
  if (r.to === "again" || r.to === "next") {
    const sent = await sendCard(app, r.p);
    await setAskResult(app, ask.id, r.to === "again" ? r.p.tier.id !== (ctx.pending as Pending).tier.id ? `级别改成了「${(await tierIn(app, r.p)).label}」，要建的单子也跟着变了，重新发了一张` : "发卡以后，这一级的流程或要建的单子改过，按现在的重新发了一张" : `在等${await nameForOthers(app, sent.userId)}点头`);
  } else if (r.to === "no") {
    await setAskResult(app, ask.id, "没有受理，什么都没有建");
    if (ask.userId !== facts.requesterId) await notify(app, { userId: facts.requesterId!, title: `${await nameForOthers(app, ask.userId)}没有接「${facts.title}」`, body: ask.answer ?? "没有说原因。", urgency: "normal" });
  }
}, (_app, ask, _ctx, by) => { if (by !== ask.userId) throw new HttpError(403, "只有这张卡问的人能点头"); }, undefined, async (app, ask, ctx) => {
  const r = await outcome(app, ask, ctx);
  return r.to === "go" ? await accept(app, r.p, ask) : undefined;
}, async (app, _ask, ctx, by, answer) => {
  if (Date.parse(String(ctx.expiresAt)) <= Date.now()) throw new HttpError(409, `${DAYS} 天没有人点，这张卡已经作废了：重新说一遍就行`);
  const r = await outcome(app, answer, ctx);
  if (r.to !== "go" && r.to !== "next") return;
  const tier = await tierIn(app, r.p);
  if (creatorOf(tier, r.p.facts) !== by) return;
  for (const { def } of await drafts(app, tier, r.p)) {
    const gap = await loginGap(app, def, by);
    if (gap) throw needLogin(gap);
  }
});
