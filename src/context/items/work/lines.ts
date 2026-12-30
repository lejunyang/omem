import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { prepareCard, planText, planId, type CardPlan } from "../../../kernel/asks/actions/plan.ts";
import { queueCard } from "../../../kernel/asks/actions/execute.ts";
import { seqFilter, seqFind, seqMap, seqSome } from "../../../core/seq.ts";
import type { z } from "zod";
import type { App } from "../../../core/app.ts";
import { lineStateSchema, NEXT_KINDS, proposeSchema } from "./line-schemas.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { HttpError, json, newId, now, truncate, zonedParts } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { runSpaceLimit } from "../../../kernel/identity/run-subjects.ts";
import { accessibleSpaces, personalSpaceId, OWNER } from "../../../core/users.ts";
import { createAsk, cancelAsk, registerAskHandler } from "../../../kernel/asks/asks.ts";
import { createRun, getRun, runUser, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { CODE_STARTERS } from "../../../agents/tool-help.ts";
import type { RefTarget } from "../changes/changes.ts";
import { validateItemRefs } from "./evidence.ts";
import { addMaterials } from "./materials.ts";
import { fingerprint, mayPropose, recordChoice } from "../choices.ts";
import { byHandRunInput, mayRunRoutine, routineRunInput } from "../members/member-routine.ts";
import { setParent } from "../parent.ts";
import { isShared, leadsLine, personOn, proposeFocus, setPart } from "../members/people.ts";
import { clearTentative, isTentative, markTentative, tentativeAmong } from "../tentative.ts";
import { judgePhase, saveWrapUp } from "../changes/lifecycle.ts";
import { addItemEvent, getItem, isClosed, upsertItem, type Item, type LineNow } from "../store.ts";
import { checkParent, descendantIds, rootOf } from "../tree.ts";

/**
 * Work lines (docs/v2/status.md “工作线”): what the owner is pushing on these weeks, as an item of kind `line`
 * with its work items under it. What a line says about itself comes from the run that looks at it about
 * once a day (channels/listen-assist.ts), handed in with `submit_line_state`:
 *
 * - `now`: one sentence as of today, the people and what each does, a sentence for each of the last weeks;
 * - `item_next`: at most three next steps, each with why and its evidence. A new look replaces the open
 *   ones (they become `expired`). A step the assistant can do on its own — reading, testing, looking at
 *   data, drafting a question: nothing posted, pushed or paid for — it starts itself (a 关注 on 只建议 leaves
 *   every step to the owner). Only a step the owner has to decide (coding, or one the look hands in with
 *   `ask`: more budget, a push, something sent outside) waits for them, as one plain sentence on the
 *   morning card: 就这么做 starts a run on it, 不用 is remembered so the next look does not suggest it again.
 *
 * An item that is not a line can carry such a step too: the one thing the assistant offers to do about an
 * item it made on its own (items/auto.ts `my_step`), put to the owner once the same way.
 *
 * The nightly work-state hands in the lines it sees the owner pushing on (`propose_lines`): one matching
 * a line already there adds its materials and hangs its loose items under it; a new one with something
 * of the owner's still open becomes a line the assistant keeps by itself (items/tentative.ts), without a
 * question.
 *
 * With 今天 on (items/today.ts) the next-step card does not go out: the morning card reads the same
 * steps (newNextSteps) and hands each answer to decideNext.
 */
export { lineStateSchema, NEXT_KINDS, proposeSchema };
export type NextKind = (typeof NEXT_KINDS)[number];
/** A step the owner set going from a notice card (items/notice-actions.ts): which notification, the option pressed (empty: their own words), what the card said. */
export type NoticeStep = { id: string; label: string; title: string; chats?: string[] };
export type NextStatus = "open" | "doing" | "done" | "declined" | "expired";
export type NextLite = {
  id: string; itemId: string; text: string; why: string; refs: string[]; kind: NextKind; status: NextStatus; runId: string | null; createdAt: string; updatedAt: string; decidedAt: string | null;
  /** What the owner is asked, in one plain sentence, when the step is theirs to decide. */
  ask?: string;
  /** On the work pages: the references naming an item or a run (items/changes.ts refTargets). */
  refTargets?: Record<string, RefTarget>;
};
type NextRow = { id: string; item_id: string; text: string; why: string; refs: string; kind: NextKind; status: NextStatus; run_id: string | null; created_at: string; updated_at: string; decided_at: string | null };
/** The owner's question rides in `refs` (no column of its own): one entry `ask:<sentence>`, taken out again here. */
const ASK_REF = "ask:";
const withAsk = (refs: string[], ask?: string) => JSON.stringify(ask?.trim() ? [...refs, `${ASK_REF}${ask.trim()}`] : refs);
const toNext = (r: NextRow): NextLite => {
  const refs = json<string[]>(r.refs, []);
  const ask = refs.find((x) => x.startsWith(ASK_REF))?.slice(ASK_REF.length);
  return { id: r.id, itemId: r.item_id, text: r.text, why: r.why, refs: refs.filter((x) => !x.startsWith(ASK_REF)), kind: r.kind, status: r.status, runId: r.run_id, createdAt: r.created_at, updatedAt: r.updated_at, decidedAt: r.decided_at, ...(ask ? { ask } : {}) };
};
/** Coding spends the budget of a delegation, and a step handed in with a question says so itself: both wait for the owner. */
export const needsOwner = (n: Pick<NextLite, "kind" | "ask">) => n.kind === "code" || !!n.ask;
/** What the owner reads for a step that waits for them: the question, else the step cut short. */
export const nextAsk = (n: Pick<NextLite, "text" | "ask">) => n.ask ?? truncate(n.text.replace(/\s+/g, " ").trim(), 80);

export async function nextOf(app: App, itemId: string, statuses: NextStatus[] = ["open", "doing"]): Promise<NextLite[]> {
  return (await all<NextRow>(app.db, `select * from item_next where item_id = ? and status in (${statuses.map(() => "?").join(",")}) order by created_at, id`, itemId, ...statuses)).map(toNext);
}
export async function getNext(app: App, id: string): Promise<NextLite> {
  const r = await one<NextRow>(app.db, "select * from item_next where id = ?", id);
  if (!r) throw new HttpError(404, `没有这条下一步：${id}`);
  return toNext(r);
}

// ------------------------------------------------------------------ the line's state

/** The line a run looks at (`lineState` in its input), checked: running, top-level, its person's. */
async function lineOfRun(app: App, runId: string) {
  const r = await getRun(app, runId);
  const id = (r.input as { lineState?: string }).lineState;
  if (!id || r.status !== "running") throw new HttpError(403, "只有看一条工作线现状的运行能交 submit_line_state");
  const item = await getItem(app, id);
  if (item.parentId) throw new HttpError(400, "只有顶层的事项有工作线的现状");
  if (await runUser(app, runId) !== item.userId) throw new HttpError(403, "不是这条线本人的运行");
  return item;
}

/** At most this many steps a day the assistant starts by itself for one person, over all their lines. */
export const AUTO_NEXT_PER_DAY = 6;

/**
 * Whether the look's steps may start without the owner: its 关注 is on 直接做 (the default), and a member has their
 * own routine. A shared line looked at without a 关注 (`listenAssist` is the line itself) has none started for it.
 */
async function mayStartItself(app: App, runId: string, item: Awaited<ReturnType<typeof getItem>>) {
  const c = ((await getRun(app, runId)).input as { listenAssist?: string }).listenAssist;
  if (c === item.id) return false;
  const assist = c ? json<{ knobs?: { assist?: string } }>((await one<{ settings: string }>(app.db, "select settings from listen_contexts where id = ?", c))?.settings, {}).knobs?.assist : undefined;
  if ((assist ?? "act") !== "act") return false;
  return item.userId === OWNER || await mayRunRoutine(app, item.userId);
}
const startedToday = async (app: App, userId: string) => (await one<{ n: number }>(app.db,
  "select count(*) n from runs where kind = 'agent' and json_extract(input, '$.lineNextAuto') = 1 and coalesce(user_id,'owner') = ? and created_at > ?", userId, new Date(Date.now() - 86400_000).toISOString()))?.n ?? 0;

/**
 * What the look at a line found: its `now` is stored, its open next steps are replaced (the old open
 * ones expire). The steps the assistant can do alone start at once (AUTO_NEXT_PER_DAY a day at most);
 * the rest wait for the owner on the daily card (newNextSteps). Nothing is sent from here.
 */
export async function submitLineState(app: App, runId: string, input: z.input<typeof lineStateSchema>) {
  const a = lineStateSchema.parse(input);
  const item = await lineOfRun(app, runId);
  const evidence = [...a.next.flatMap((n) => n.refs), ...(a.phase?.refs ?? [])].filter((r) => /^(src|mem|msg):/.test(r));
  await validateItemRefs(app, evidence, item.userId);
  // A shared line (items/people.ts): everyone on it reads what is handed in, so it cites only what is kept in its space.
  const shared = await isShared(app, item);
  if (shared) for (const r of evidence) {
    const m = /^(src|mem):([A-Za-z0-9_-]+)/.exec(r);
    const at = !m ? null : (m[1] === "src" ? await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", m[2]) : await one<{ space_id: string }>(app.db, "select space_id from memories where id = ?", m[2]))?.space_id;
    if (m && at !== item.spaceId) throw new HttpError(400, `这是共同的线，线上的人都看得到：只能引用空间 ${item.spaceId} 里的材料和记忆，${r} 不在那里`);
  }
  if (a.for_people.length && !shared) throw new HttpError(400, "这条线没有跟进人：不用交 for_people");
  for (const p of a.for_people) if (!await personOn(app, item.id, p.user_id)) throw new HttpError(400, `${p.user_id} 不在这条线上：for_people 只写任务里列出的跟进人`);
  // The wrap-up after the line ended (items/lifecycle.ts): its closing summary, no next steps.
  if (((await getRun(app, runId)).input as { lineWrapUp?: boolean }).lineWrapUp) {
    if (!a.summary) throw new HttpError(400, "收尾要写 summary：做成了什么、关键决定、上线后数字怎么样、还剩什么");
    await saveWrapUp(app, item, a.now, a.summary, runId);
    await setRunOutput(app, runId, { lineState: { itemId: item.id, wrapUp: true } });
    return `已把收尾小结记在「${truncate(item.title, 40)}」上。不用再通知本人，用一句话结束。`;
  }
  const at = now();
  const state: LineNow = { ...(item.now?.summary ? { summary: item.now.summary, summaryAt: item.now.summaryAt } : {}), text: a.now, people: a.people.map((p) => ({ name: p.name, ...(p.open_id ? { openId: p.open_id } : {}), role: p.role })), weeks: a.weeks, at, runId };
  const plans = await seqMap(a.next, async n => {
    if (!n.operations) return null;
    const sourceRefs = n.refs.filter(r => /^(src|mem|msg):/.test(r));
    const { noticeChats } = await import("../notice-actions.ts");
    return prepareCard(app, { userId: item.userId, spaceId: item.spaceId, chats: await noticeChats(app, sourceRefs),
      sourceRefs, itemId: item.id, module: "lines" }, n.operations);
  });
  const ids: string[] = [];
  const closed = isClosed(item.status);
  await tx(app.db, async () => {
    await run(app.db, "update items set now = ? where id = ?", JSON.stringify(state), item.id);
    if (closed) return;
    await run(app.db, "update item_next set status = 'expired', updated_at = ? where item_id = ? and status = 'open'", at, item.id);
    for (const [index, n] of a.next.entries()) {
      const plan = plans[index];
      const id = newId("nx");
      await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,run_id,created_at,updated_at) values(?,?,?,?,?,?,'open',?,?,?)", id, item.id, n.text, n.why, withAsk(n.refs, n.ask || (plan ? n.text : undefined)), n.kind, runId, at, at);
      if (plan) await setKv(app, planKey(id), JSON.stringify(plan));
      ids.push(id);
    }
  });
  // What needs nobody's word starts now; one that fails to start stays open for the owner.
  const started: string[] = [];
  if (ids.length && await mayStartItself(app, runId, item)) {
    let room = AUTO_NEXT_PER_DAY - await startedToday(app, item.userId);
    for (const id of ids) {
      if (room <= 0) break;
      if (needsOwner(await getNext(app, id))) continue;
      // A member's steps count against their daily cap of routine runs too (items/member-routine.ts).
      if (item.userId !== OWNER && !await mayRunRoutine(app, item.userId)) break;
      try { await decideNext(app, id, "doing", item.userId, "agent"); started.push(id); room--; } catch (e) { console.warn(`[omem] 下一步没能自己开始：${(e as Error).message}`); }
    }
  }
  // Where the look thinks the line is: the host acts only with enough confidence (items/lifecycle.ts).
  const phase = a.phase && !closed ? await judgePhase(app, item.id, a.phase, runId) : "";
  // Each person's sentence, kept only when it says something new; a focus proposed only to someone who set none.
  const parts = (await seqFilter(a.for_people, (p) => setPart(app, item.id, p.user_id, p.text, runId))).map((p) => p.user_id);
  for (const p of a.for_people) if (p.focus) await proposeFocus(app, item.id, p.user_id, p.focus);
  await setRunOutput(app, runId, { lineState: { itemId: item.id, next: ids, ...(started.length ? { started } : {}), ...(a.phase ? { phase: { ...a.phase, applied: phase } } : {}), ...(parts.length ? { parts } : {}) } });
  await app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
  const waiting = ids.length - started.length;
  const said = !ids.length ? "（这次没有下一步）" : `和 ${ids.length} 条下一步（${[started.length ? `${started.length} 条不用本人拍板，已经开始做` : "", waiting ? `${waiting} 条等本人在早上的卡片上定` : ""].filter(Boolean).join("，")}）`;
  const forThem = a.for_people.length ? `给 ${parts.length} 个跟进人写了新的“和你有关的”${a.for_people.length > parts.length ? `（${a.for_people.length - parts.length} 个和上次一样，没变）` : ""}。` : "";
  return `已记下「${truncate(item.title, 40)}」的现状${said}。${forThem}${phase}不用再通知本人，用一句话结束。`;
}

/** The owner's latest 不用 on this line's suggestions: the look reads them so it does not suggest them again. */
export async function declinedNext(app: App, itemId: string, limit = 8) {
  return (await all<NextRow>(app.db, "select * from item_next where item_id = ? and status = 'declined' order by decided_at desc limit ?", itemId, limit)).map(toNext);
}

// ------------------------------------------------------------------ the daily card

const CARD_DAY = "line_next_card_day", CARD_AT = "line_next_card_at";
/** Where the last card that offered a person's steps is kept: the owner's as before, each member's apart. */
const cardAt = (userId: string) => userId === OWNER ? CARD_AT : `${CARD_AT}:${userId}`;
const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? null;
const setKv = (app: App, key: string, value: string) => run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);
const CHOICES = ["就这么做", "不用"];
const planKey = (id: string) => "line-next-plan:" + id;
const stepPlan = async (app: App, id: string) => json<CardPlan | null>(await kv(app, planKey(id)), null);

/** Large batches show overflow plans in their own confirmation, never approve a shortened preview. */
export async function nextPreviews(app: App, rows: NextLite[]) {
  const reviews: Record<string, string> = {};
  const blocks: string[] = [];
  let bytes = 0;
  for (const [i, row] of rows.entries()) {
    const plan = await stepPlan(app, row.id);
    if (!plan) continue;
    const text = `**第 ${i + 1} 项 · ${nextAsk(row)}**\n\n${planText(plan)}`;
    if (bytes + Buffer.byteLength(text) > 10000) {
      blocks.push(`第 ${i + 1} 项选“就这么做”后，另发完整操作让你确认。`);
      continue;
    }
    blocks.push(text);
    bytes += Buffer.byteLength(text);
    reviews[row.id] = planId(plan);
  }
  return { reviews, details: blocks.length ? "\n\n" + blocks.join("\n\n") : "" };
}
export const nextReview = (ctx: Record<string, unknown>, id: string) => (ctx.reviews as Record<string, string> | undefined)?.[id];
/** When the day's card goes out: the first set time of `notify.laterTimes`, else 10:00. */
function cardMinute(app: App) {
  const minutes = app.config.notify.laterTimes.flatMap((t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t); return m ? [Number(m[1]) * 60 + Number(m[2])] : []; });
  return minutes.length ? Math.min(...minutes) : 10 * 60;
}

/**
 * The steps that wait for a person's word, made since the last card offered them (this card or 今天): a
 * line's, and the one offer on an item the assistant made on its own (still a candidate, items/auto.ts).
 * What the assistant started itself is `doing` and not among them.
 */
export async function newNextSteps(app: App, userId: string) {
  return (await all<NextRow & { title: string }>(app.db,
    `select n.*, i.title from item_next n join items i on i.id = n.item_id
      where n.status = 'open' and n.created_at > ? and coalesce(i.user_id,'owner') = ? and i.status not in ('done','cancelled','expired')
      order by i.title, n.created_at limit 30`, await kv(app, cardAt(userId)) ?? "", userId)).map((r) => ({ ...r, ...toNext(r), title: r.title }));
}
/** The person's next steps made until now were offered: their next card starts after them. */
export const markNextShown = (app: App, at = new Date(), userId: string) => setKv(app, cardAt(userId), at.toISOString());
export const NEXT_CHOICES = CHOICES;

/**
 * Heartbeat with 今天 off: once a day, at its time, one card with the steps that wait for the owner made
 * since the last card, grouped by line, each 就这么做 / 不用 (one ask the host handles, `line-next`). Null
 * when it is not time yet, the card already went today, or there is nothing new. Null, and nothing marked,
 * while the lines module is off (src/context/items/lines/module.ts).
 */
export async function lineNextDue(app: App, at = new Date(), userId: string) {
  if (!contextActive("lines")) return null;
  const local = zonedParts(at, app.config.timezone);
  if (local.hour * 60 + local.minute < cardMinute(app) || await kv(app, CARD_DAY) === local.date) return null;
  await setKv(app, CARD_DAY, local.date);
  const rows = await newNextSteps(app, userId);
  if (!rows.length) return null;
  await markNextShown(app, at, userId);
  const byLine = new Map<string, typeof rows>();
  for (const r of rows) byLine.set(r.item_id, [...byLine.get(r.item_id) ?? [], r]);
  const body = [...byLine.values()].map((list) => [`**${list[0].title}**`, ...list.map((n) => `- ${nextAsk(n)}`)].join("\n")).join("\n\n");
  const single = rows.length === 1;
  const preview = await nextPreviews(app, rows);
  const question = `这几步要你点头我才做（${rows.length} 条）。就这么做的，我接着去做；不用的，以后少提这类。\n\n${body}${preview.details}`;
  const full = preview.details ? { body: question } : null;
  return createAsk(app, {
    runId: null, conversationId: null, userId, allowText: false, question,
    options: single ? CHOICES.map((label) => ({ label })) : [],
    ui: single ? full : { ...full, fields: rows.map((n) => ({ id: n.id, type: "choice" as const, label: truncate(`「${truncate(n.title, 30)}」${nextAsk(n)}`, 200), required: false, options: CHOICES })) },
    context: { handler: "line-next", next: rows.map((r) => r.id), reviews: preview.reviews },
  });
}

/** Tools an unattended next step may not use: it does not post, invite, make rules or watches; it codes only when the step is coding. */
export const nextDenied = (kind: NextKind) => ["lark_send", "lark_card", "request_command_approval", "lark_write", "lark_invite", "lark_chat_create", "lark_chat_manage", "save_rule", "set_chat_watch", "notify", ...(kind === "code" ? [] : CODE_STARTERS)];

async function nextTask(app: App, n: NextLite, line: Awaited<ReturnType<typeof getItem>>, actor: "user" | "agent" = "user", notice?: NoticeStep) {
  const others = (await nextOf(app, line.id)).filter((x) => x.id !== n.id);
  const how: Record<NextKind, string> = {
    read: "读相关的材料和会话，把要弄清的弄清，结论写清楚，带引用。",
    test: "按事项和需求点写出要测的、能跑的就跑（只读环境、测试账号），结果逐条写清。",
    code: "需要改代码的，用 delegate_code 交办（item_id 填对应的工作项），交办之前先读材料把要改的写清。",
    ask: "不要直接发消息：写清要问谁、问什么、为什么，起草好问题给本人看。",
    data: "用 metric_read 看相关指标，或按技能 observation-plan 补观测计划，把看到的变化和判断写清。",
  };
  return [
    `# ${line.kind === "line" ? "工作线" : "事项"}「${line.title}」（${line.id}）的一步：${n.text}`,
    "",
    notice
      ? `本人在一张提醒卡片上${notice.label ? `选了「${notice.label}」` : "写了要你做的"}，要你接着做这一步。卡片当时说的是：${truncate(notice.title, 80)}。`
      : actor === "user"
      ? "本人点了“就这么做”。"
      : "这一步不用本人拍板，你自己直接做：只读、可撤回，不推送、不对外发消息、不追加预算、不改线上。做着发现有要本人定的，停在那里，把要他定什么用一句话写清。",
    n.why ? `为什么：${n.why}` : "",
    n.refs.length ? `依据：${n.refs.join(" ")}` : "",
    line.now ? `\n## 这条线现在\n\n${line.now.text}${line.now.people.length ? `\n相关的人：${line.now.people.map((p) => `${p.name}（${p.role}）`).join("、")}` : ""}` : "",
    others.length ? `\n## 这条线别的下一步（这次不做）\n\n${others.map((x) => `- ${x.text}`).join("\n")}` : "",
    "",
    "# 要你做的",
    "",
    notice ? (notice.chats?.length
      ? `先核对目标群。可用 lark_send(chat_id, text, mentions) 给本人提交群提醒草稿，限这些引用群：${notice.chats.join("、")}。机器人没进群也可以提交，宿主会核对谁能邀请它。本人确认后才邀请和发送，没收到回执别说已发。`
      : "提醒没有引用群消息，不能发群消息。查清后给本人文案，说明还缺什么。") : how[n.kind],
    actor === "user" ? "先 read_item 读这件事和工作项。未展示具体参数的操作仍要按权限确认。能查的查清，能办的办掉，按工具权限和审批执行。只用 upsert_item 的 note 记进展，不改状态。"
      : "先 read_item 读这件事和它下面的工作项。不在群里发消息、不拉人、不建规则；要改事项的只记进展（upsert_item 的 note），不改它的状态。",
    `最后写一段结论：做了什么、看到了什么、还剩什么要本人定。它会记在这件事的时间线和会话里${actor === "user" ? "，并告诉本人" : "；不另外通知本人，明早的卡片上会有一句"}。`,
  ].filter((x) => x !== "").join("\n");
}

/**
 * One next step decided: `doing` starts one run on it (the item's space, its own lane), `declined` is
 * remembered for the next look, `done` closes it. `by` is the person whose line it is; `actor` says who
 * decided: the owner (card, web), or the assistant starting a step that needs nobody's word
 * (submitLineState), which is told to stop at anything that does. An item the assistant made on its own
 * becomes a real one when the owner takes up its step, and a line the assistant put together is theirs
 * from then on. An answer the card still waits for is settled there too.
 */
export async function decideNext(app: App, id: string, status: "doing" | "declined" | "done", by: string, actor: "user" | "agent" = "user", notice?: NoticeStep, review?: string) {
  const n = await getNext(app, id);
  let line = await getItem(app, n.itemId);
  if (!await leadsLine(app, line, by)) throw new HttpError(403, "只有这条线本人能定它的下一步");
  if (status === "doing" && n.status !== "open" && n.status !== "declined") throw new HttpError(409, n.status === "doing" ? "这一步已经在做了" : "这一步已经处理过了");
  if (status === "declined" && n.status !== "open") throw new HttpError(409, "只有还没定的下一步能选不用");
  const at = now();
  let runId: string | null = null;
  if (status === "doing") {
    const plan = await stepPlan(app, id);
    if (plan && (actor !== "user" || plan.scope.userId !== by || line.spaceId !== plan.scope.spaceId || isClosed(line.status)))
      throw new HttpError(403, "只有本人能确认仍在跟进的下一步");
    if (plan && !review) {
      await createAsk(app, { userId: by, runId: null, conversationId: null, allowText: false,
        question: `${nextAsk(n)}\n\n${planText(plan)}`, ui: { body: `${nextAsk(n)}\n\n${planText(plan)}` }, options: CHOICES.map(label => ({ label })),
        context: { handler: "line-next", next: [id], reviews: { [id]: planId(plan) } } });
      return { ...n, confirmationPending: true };
    }
    if (plan && review !== planId(plan)) throw new HttpError(409, "下一步的操作有变化，请重新确认");
    if (actor === "user") {
      if (line.status === "candidate") line = await upsertItem(app, line.id, { status: line.kind === "waiting" ? "waiting" : "open", note: "本人让我动手做它的一步，这件事留下了" }, "user");
      if (await clearTentative(app, await rootOf(app, line.id))) await addItemEvent(app, await rootOf(app, line.id), "note", "本人定了这条线的一步：它不再是暂定的", "user");
    }
    // Whoever decides it has it done as themselves; what the assistant starts by itself runs as the 主人.
    const userId = actor === "user" ? by : line.userId;
    const r = plan ? { id: await queueCard(app, by, { kind: "next", id, option: 0 }, plan) } : await createRun(app, {
      kind: "agent", spaceId: line.spaceId, lane: `line-next:${line.id}`, userId,
      title: `下一步「${truncate(n.text, 40)}」`,
      input: {
        spec: "assistant", task: await nextTask(app, n, line, actor, notice), lineNext: n.id, ...(actor === "agent" ? { lineNextAuto: true } : {}), ...(notice ? { fromNotice: notice } : {}),
        // A member's line runs on the account sources the owner allows for them, in order; what the assistant
        // starts by itself is a routine run, counted against their daily cap (items/member-routine.ts).
        ...(actor === "agent" ? routineRunInput(app, userId) : byHandRunInput(app, userId)),
        // Only unattended work uses the background exclusions. Newly discovered actions require an exact preview.
        assistantScope: { spaces: [...new Set([line.spaceId, "personal"])], userId, denyTools: actor === "agent" || !moduleEnabled("actions") ? nextDenied(n.kind) : [], lark: { chats: notice?.chats ?? (actor === "user" ? await (await import("../notice-actions.ts")).noticeChats(app, n.refs) : []), draft: true } },
      },
    });
    runId = r.id;
  }
  await run(app.db, "update item_next set status = ?, run_id = coalesce(?, run_id), decided_at = ?, updated_at = ? where id = ?", status, runId, at, at, id);
  await addItemEvent(app, line.id, "note", status === "doing" ? `${actor === "agent" ? "我自己开始做下一步" : "下一步开始做"}：${n.text}` : status === "declined" ? `下一步不用：${n.text}` : `下一步做完：${n.text}`, actor, [], runId ?? undefined);
  await app.emit({ type: "changed", entity: "item", id: line.id, spaceId: line.spaceId });
  // The day's card that still offers this one: settled once none of its steps is left open.
  for (const a of await all<{ id: string; context: string }>(app.db, "select id, context from asks where status = 'pending' and json_extract(context, '$.handler') = 'line-next'")) {
    const ids = json<{ next?: string[] }>(a.context, {}).next ?? [];
    if (ids.includes(id) && !await one(app.db, `select 1 from item_next where status = 'open' and id in (${ids.map(() => "?").join(",")})`, ...ids)) await cancelAsk(app, a.id, "已在网页上逐条处理");
  }
  return { ...await getNext(app, id), runId: runId ?? n.runId };
}

registerAskHandler("line-next", async (app, ask, ctx) => {
  const ids = (ctx.next as string[] | undefined) ?? [];
  for (const id of ids) {
    const n = await one<NextRow>(app.db, "select * from item_next where id = ?", id);
    if (!n || n.status !== "open") continue;
    const picked = ids.length === 1 ? (ask.choice === null ? null : CHOICES[ask.choice]) : String(ask.value?.[id] ?? "");
    if (picked === CHOICES[0]) await decideNext(app, id, "doing", ask.answeredBy ?? ask.userId, "user", undefined, nextReview(ctx, id));
    else if (picked === CHOICES[1]) await decideNext(app, id, "declined", ask.answeredBy ?? ask.userId);
  }
}, (_app, ask, _ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有本人能定各条线的下一步");
});

/**
 * A next step's run ended: the step is done, its conclusion goes on the timeline and into the line's 关注
 * conversation. The owner is told when they started it; what the assistant started itself is a sentence on
 * the next morning's card (items/today.ts), not a notification.
 */
export async function nextRunDone(app: App, nextId: string, runId: string, answer: string, completed = true) {
  const n = await one<NextRow>(app.db, "select * from item_next where id = ?", nextId);
  if (!n || n.status !== "doing" || n.run_id !== runId) return;
  const at = now();
  if (!(await run(app.db, "update item_next set status = ?, updated_at = ? where id = ? and status = 'doing' and run_id = ?", completed ? "done" : "expired", at, nextId, runId)).changes) return;
  const result = completed ? "下一步做完" : "下一步未完成";
  const line = await getItem(app, n.item_id);
  await addItemEvent(app, line.id, "note", `${result}：${n.text}\n${truncate(answer, 600)}`, "agent", [], runId);
  const { itemContext } = await import("../../../loops/intake/listen.ts");
  const c = await itemContext(app, line.id);
  if (c?.conversationId) {
    const { addMessage } = await import("../../../kernel/agent/session/threads.ts");
    await addMessage(app, c.conversationId, "user", `（${result}：${n.text}）\n\n${truncate(answer, 4000)}`, null, { command: true, lineNext: nextId, runId });
  }
  const input = (await getRun(app, runId)).input as { lineNextAuto?: boolean; fromNotice?: NoticeStep };
  if (input.lineNextAuto) return;
  const { notify } = await import("../../../kernel/asks/notify.ts");
  // Pressed on a notice card (items/notice-actions.ts): the owner is waiting for it, so it is told now, as the result of that card.
  if (input.fromNotice) {
    await notify(app, { userId: line.userId, title: `「${truncate(line.title, 30)}」：${truncate(input.fromNotice.label || n.text, 30)}，做完了`, body: truncate(answer, 1500), urgency: "normal", need: "result", entity: "item", entityId: line.id, sourceRefs: [], graceDone: true, link: `#/runs/${runId}`, runId });
    return;
  }
  await notify(app, { userId: await runUser(app, runId), title: `「${truncate(line.title, 30)}」的${completed ? "下一步做完了" : result}`, body: `**${n.text}**\n\n${truncate(answer, 1500)}`, urgency: completed ? "later" : "normal", link: `#/work/${line.id}`, runId });
}

// ------------------------------------------------------------------ proposed lines

type Proposal = { key: string; name: string; goal: string; items: string[]; sources: string[] };
const norm = (s: string) => s.replace(/[\s「」“”"'·・\-—_/]+/g, "").toLowerCase();
const declinedKey = (name: string, userId: string) => `line_declined:${personalSpaceId(userId) === "personal" ? "" : userId + ":"}${norm(name).slice(0, 80)}`;
const DECLINE_MS = 14 * 86400_000;

/** The sources a proposal names (a chat by its id or its captured source, documents), as material ids its person may read. */
async function proposalSources(app: App, chats: string[], sources: string[], userId: string) {
  const allowed = await accessibleSpaces(app, userId);
  const out = new Set<string>();
  for (const c of chats) {
    const id = c.startsWith("src:") ? c.slice(4).split("#")[0] : (await one<{ id: string }>(app.db, "select id from sources where uri = ? and deleted_at is null order by captured_at limit 1", `lark:${c}`))?.id;
    if (id) out.add(id);
  }
  for (const s of sources) out.add(s.replace(/^src:/, "").split("#")[0]);
  return seqFilter([...out], async (id) => {
    const s = await one<{ space_id: string }>(app.db, "select space_id from sources where id = ? and deleted_at is null", id);
    return !!s && (!allowed || allowed.includes(s.space_id));
  });
}

/** Open lines of a person: kind `line`, not closed. */
export const openLines = (app: App, userId: string) => all<{ id: string; title: string; space_id: string }>(app.db, "select id, title, space_id from items where kind = 'line' and coalesce(user_id,'owner') = ? and status not in ('done','cancelled','expired','candidate') order by created_at", userId);

/** Materials and loose items of a proposal into a line: only adds (what is there stays), each item that hangs under nothing. */
async function intoLine(app: App, lineId: string, p: { items: string[]; sources: string[] }, by: "agent" | "user", userId: string, runId?: string) {
  const have = new Set((await all<{ ref: string }>(app.db, "select ref from item_materials where item_id = ? and kind = 'source'", lineId)).map((r) => r.ref));
  const fresh = p.sources.filter((s) => !have.has(s));
  let materials = 0, hung = 0;
  for (const ref of fresh) {
    try { materials += (await addMaterials(app, lineId, [{ kind: "source", ref }], userId, by)).length; } catch { /* One it may not read is left out. */ }
  }
  for (const id of p.items) {
    const it = await one<{ parent_id: string | null; kind: string; status: string; user_id: string | null }>(app.db, "select parent_id, kind, status, user_id from items where id = ?", id);
    if (!it || it.parent_id || id === lineId || it.kind === "line" || isClosed(it.status) || (it.user_id ?? OWNER) !== userId) continue;
    try { await checkParent(app, id, lineId); await setParent(app, id, lineId, by, runId); hung++; } catch { /* Too deep, or another person's: left where it is. */ }
  }
  return { materials, hung };
}

/** The assistant keeps at most this many lines of its own at a time: each is looked at about once a day. */
export const TENTATIVE_MAX = 5;

/**
 * The tool `propose_lines` (role work-state): a line that matches an open one (one of its items is
 * listed, or the same name) adds to it at once. A new one becomes a line the assistant keeps by itself
 * (items/tentative.ts), without asking — when at least one of its items is the person's own, still open
 * and under no line yet: what has ended or is someone else's makes no line. Names the owner dissolved or
 * said 不用 to are not made again for 14 days.
 */
export async function proposeLines(app: App, runId: string, input: z.input<typeof proposeSchema>, scope?: string[] | null) {
  const a = proposeSchema.parse(input);
  const r = await getRun(app, runId);
  if (r.kind !== "work-state" || r.status !== "running") throw new HttpError(403, "只有每晚的近况整理能归工作线");
  const userId = await runUser(app, runId);
  const queued = await runSpaceLimit(app, runId);
  const within = (id: string) => (!scope || scope.includes(id)) && (!queued || queued.includes(id));
  const writable = async (id: string) => within(id) && await can(app, userId, "items.edit", id);
  const out: string[] = [];
  for (const p of a.lines) {
    const lines = await seqFilter(await openLines(app, userId), l => writable(l.space_id));
    const items = await seqFilter([...new Set(p.items)], async (id) => {
      const item = await one<{ space_id: string }>(app.db, "select space_id from items where id = ? and user_id = ?", id, userId);
      return !!item && await writable(item.space_id);
    });
    const sources = await seqFilter(await proposalSources(app, p.chats, p.sources, userId), async id => {
      const s = await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", id);
      return !!s && within(s.space_id) && await sourceVisible(app, userId, id) === true;
    });
    const match = await seqFind(lines, async (l) => norm(l.title) === norm(p.name) || await seqSome(items, async (id) => id === l.id || await rootOf(app, id) === l.id || (await descendantIds(app, l.id)).includes(id)));
    if (match) {
      const got = await intoLine(app, match.id, { items, sources }, "agent", userId, runId);
      out.push(`「${p.name}」就是已有的工作线 ${match.id}「${match.title}」：${got.materials || got.hung ? `补了 ${got.materials} 份材料，${got.hung} 件事项归到它下面` : "没有要补的"}`);
      continue;
    }
    const declined = (await one<{ value: string }>(app.db, "select value from kv where key = ?", declinedKey(p.name, userId)))?.value;
    if (declined && Date.now() - Date.parse(declined) < DECLINE_MS) { out.push(`「${p.name}」本人 ${declined.slice(0, 10)} 说过不用，两周内不再归`); continue; }
    // Said 不用 in any place: the one record of the owner's choices (items/choices.ts).
    const said = await mayPropose(app, userId, "line", fingerprint(p.name));
    if (!said.ok) { out.push(`「${p.name}」${said.why}，两周内不再归`); continue; }
    // Only what the person still has open and loose can make a line.
    const open = await seqFilter(items, async (id) => {
      const it = await one<{ status: string; kind: string; parent_id: string | null }>(app.db, "select status, kind, parent_id from items where id = ?", id);
      return !!it && !it.parent_id && it.kind !== "line" && !isClosed(it.status) && it.status !== "candidate";
    });
    if (!open.length) { out.push(`「${p.name}」没有归成线：列出的事项都结束了、已经在别的线下，或者不是本人的。一条线要有本人还在推动、没结束的事`); continue; }
    const mine = (await tentativeAmong(app, lines.map((l) => l.id))).size;
    if (mine >= TENTATIVE_MAX) { out.push(`「${p.name}」先不归：我自己归的线已经有 ${mine} 条，等它们结束或本人留下、解散了再归新的`); continue; }
    const line = await createLine(app, { name: p.name, goal: p.goal, items: open, sources }, userId, "agent");
    await markTentative(app, line.id);
    await addItemEvent(app, line.id, "note", `我自己归的线（暂定，不用你确认）：${p.why}`, "agent", [], runId);
    out.push(`「${p.name}」归成了一条我自己跟着的线 ${line.id}（${open.length} 件事项，${sources.length} 份材料）。不问本人；它在工作页上能看到、改名、解散，有了要本人定的具体事才会出现在给本人的卡片上`);
  }
  return out.join("\n");
}

/** The owner keeps a line the assistant put together: a line like any other from now on. */
export async function keepLine(app: App, id: string, by: string) {
  const line = await getItem(app, id);
  if (!await leadsLine(app, line, by)) throw new HttpError(403, "只有这条线本人能留下它");
  if (await clearTentative(app, id)) await addItemEvent(app, id, "note", "本人留下了这条我归的线", "user");
  await app.emit({ type: "changed", entity: "item", id, spaceId: line.spaceId });
  return getItem(app, id);
}

/**
 * The owner dissolves a line the assistant put together: the items under it go back to standing on their
 * own (nothing of theirs is closed), the line is cancelled, and its name is not made into a line again for
 * 14 days. Only for a line still the assistant's own; one the owner keeps is ended the usual way.
 */
export async function dissolveLine(app: App, id: string, by: string) {
  const line = await getItem(app, id);
  if (!await leadsLine(app, line, by)) throw new HttpError(403, "只有这条线本人能解散它");
  if (line.kind !== "line" || !await isTentative(app, id)) throw new HttpError(409, "只有我自己归的、还没被你留下的线能解散；别的线在它的页面上结束");
  const kids = await all<{ id: string }>(app.db, "select id from items where parent_id = ?", id);
  for (const k of kids) await setParent(app, k.id, null, "user");
  await recordChoice(app, { userId: by, kind: "line", target: fingerprint(line.title), choice: "drop", via: "web" });
  await setKv(app, declinedKey(line.title, line.userId), now());
  const closed = await upsertItem(app, id, { status: "cancelled", note: `本人解散了这条我归的线，下面 ${kids.length} 件事项各自留着` }, "user");
  await clearTentative(app, id);
  return closed;
}

/** A new line from a proposal (or by hand): the item, its materials, the loose items under it, and its 关注 (only reading, suggesting). */
export async function createLine(app: App, p: { name: string; goal?: string; items?: string[]; sources?: string[]; spaceId?: string }, userId: string, by: "user" | "agent" = "user") {
  const spaces = (await seqMap(p.items ?? [], async (id) => (await one<{ space_id: string }>(app.db, "select space_id from items where id = ?", id))?.space_id)).filter((x): x is string => !!x);
  const common = [...new Set(spaces)].sort((a, b) => spaces.filter((s) => s === b).length - spaces.filter((s) => s === a).length)[0];
  const line = await upsertItem(app, undefined, { kind: "line", title: p.name, detail: p.goal ?? "", spaceId: p.spaceId ?? common ?? personalSpaceId(userId), userId }, by);
  await intoLine(app, line.id, { items: p.items ?? [], sources: p.sources ?? [] }, by, userId);
  const { setItemListening } = await import("../../../loops/intake/listen-items.ts");
  await setItemListening(app, line.id, true, { reply: "none" });
  return getItem(app, line.id);
}

/**
 * The owner's answer on one proposed line. Lines are no longer put to the owner (proposeLines); this
 * settles a card sent before that: 建 makes it, 不用 is remembered for 14 days, 并进「…」 adds it to that
 * open line. A line of that name made meanwhile is not made twice. Returns what was done, or "" (always,
 * while the lines module is off).
 */
export async function decideProposal(app: App, p: Proposal, picked: string, lines: { id: string; label: string }[], userId: string) {
  if (!contextActive("lines")) return "";
  if (picked === "建") {
    if ((await openLines(app, userId)).some((l) => norm(l.title) === norm(p.name))) return "";
    await createLine(app, p, userId, "user");
    return "built";
  }
  if (picked === "不用") { await setKv(app, declinedKey(p.name, userId), now()); return "declined"; }
  const line = lines.find((l) => l.label === picked);
  const open = line && await one<{ status: string }>(app.db, "select status from items where id = ?", line.id);
  if (line && open && !isClosed(open.status)) { await intoLine(app, line.id, p, "user", userId); return "merged"; }
  return "";
}
export type { Proposal };

registerAskHandler("line-propose", async (app, ask, ctx) => {
  const proposals = (ctx.proposals as Proposal[] | undefined) ?? [];
  const lines = (ctx.lines as { id: string; label: string }[] | undefined) ?? [];
  for (const p of proposals) await decideProposal(app, p, String(ask.value?.[p.key] ?? ""), lines, ask.userId);
}, (_app, ask, _ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有本人能定要不要建工作线");
});

/** The top-level item of an item, as a line (used by the work page and refresh). */
export const lineOf = async (app: App, itemId: string) => getItem(app, await rootOf(app, itemId));

/** 现状从什么时候起没有变化；不给 `since` 就去掉（又要看了）。 */
export async function noteUnchanged(app: App, item: Item, since?: string) {
  if (item.now && item.now.quietSince !== since) await run(app.db, "update items set now = ? where id = ?", JSON.stringify({ ...item.now, quietSince: since }), item.id);
}
