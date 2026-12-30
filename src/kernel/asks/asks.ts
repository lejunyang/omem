import { seqFilter } from "../../core/seq.ts";
import { emitTelemetry } from "../modules/plugins/telemetry/telemetry.ts";
import { telemetryRunScope } from "../modules/plugins/telemetry/telemetry-context.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx, withinTx, dbTurn, dbStart, dbBegun, dbEvent, dbAfter } from "../../core/db.ts";
import { HttpError, json, newId, now, truncate, webLink } from "../../core/util.ts";
import { addressAsk, addressedTo, requireAnswerer, saveAddressedAsk, type AnswerPolicy, type AskAddress } from "./recipients.ts";
import { OPTION_LABEL_MAX, fieldsText, hasUi, normalizeAnswers, summarizeAnswers, viewText, type AskUi, type ViewComponent } from "./ui-blocks.ts";
import { noteChoices } from "../../context/items/choices.ts";
import { takeGroupStep, type GroupSteps } from "./group/steps.ts";
import { stageCardUi } from "../../loops/flows/stages/card.ts";
import { askActions, askHandlers, askLapses, CHANGED_ASK, disabledAskModule, type AnswerInput } from "./handlers.ts";
export { isImmediateAsk, registerAskAction, registerAskHandler, registerAskLapse } from "./handlers.ts";

/** Marks a line of a tool's result that is for the agent (how to go on), not for the owner reading the approval's outcome. */
export const AGENT_NOTE = "（给 Agent）";
/** A tool result as the owner sees it after approving: without the lines meant for the agent. */
export const forOwner = (text: string) => text.split("\n").filter((l) => !l.startsWith(AGENT_NOTE)).join("\n");

/**
 * Questions reach a waiting agent or return to the conversation when its run ends.
 * Suggestions send the selected message. A tool approval resumes the original call
 * with its saved scope after checking the recipient's current authority.
 */
export type AskKind = "question" | "suggestion" | "approval";
/** `style: "default"`: a quiet button even when it is the first (an action for when something is wrong, like 撤回); otherwise the first option is the highlighted one. */
export type AskOption = { label: string; message?: string; style?: "default" };
export type Ask = {
  stageCard?: import("../../loops/flows/stages/card.ts").StageCard;
  id: string;
  runId: string | null;
  conversationId: string | null;
  userId: string;
  /** The host's recipient list at creation. A grant can be revoked while the question waits. */
  answerers?: string[];
  kind: AskKind;
  question: string;
  options: AskOption[];
  allowText: boolean;
  /** Buttons any omem member of the group may press, each once (group/steps.ts): which were, and by whom. */
  steps?: GroupSteps["taken"];
  tool: string | null;
  args: Record<string, unknown> | null;
  status: "pending" | "answered" | "cancelled";
  answer: string | null;
  choice: number | null;
  cardChoice?: boolean;
  approved: boolean | null;
  /** What the approved tool returned, or the host's receipt for its own decision. */
  result: string | null;
  /** The answer belongs to a host handler or has already reached the agent. */
  consumed: boolean;
  /** Put in front of the owner (suggestions wait for the reply to be delivered first). */
  shownAt: string | null;
  createdAt: string;
  answeredAt: string | null;
  answeredBy: string | null;
  /** The host acts on the answer (review and coding decisions); free text in the chat does not answer it. */
  handler: string | null;
  /** A form and what to look at (docs/v2/kernel/interactive-ui.md). */
  ui: AskUi | null;
  /** The form's checked answers. */
  value: Record<string, unknown> | null;
  /** Asked of someone else (`ask_user` with `to`): whose assistant asked, and the name of the person asked. */
  askedBy: string | null;
  toName: string | null;
  /** Why it lapsed without an answer (ask-expiry.ts: the owner went on, its work or item ended, left too long, withdrawn). */
  lapsed?: string | null;
  /** What its closed card says in place of “已失效”, when lapsing is not a loss (a change that stays: “已保留”). */
  lapsedAs?: string | null;
};

export type { Row as AskRow };
type Row = {
  id: string;
  run_id: string | null;
  conversation_id: string | null;
  user_id: string;
  kind: AskKind;
  question: string;
  options: string;
  allow_text: number;
  tool: string | null;
  args: string | null;
  context: string | null;
  status: Ask["status"];
  answer: string | null;
  choice: number | null;
  approved: number | null;
  result: string | null;
  consumed: number;
  shown_at: string | null;
  created_at: string;
  answered_at: string | null;
  answered_by: string | null;
  ui: string | null;
  value: string | null;
};

export function toAsk(r: Row, requester?: string): Ask {
  const context = JSON.parse(r.context ?? "{}") as { cardPlans?: Record<number, unknown>; answerPolicy?: AnswerPolicy; steps?: GroupSteps; operationApproval?: unknown; askedBy?: string; toName?: string; supervisorTaskId?: string; codeQuestionWorkId?: string; lapsed?: string; lapsedAs?: string; handler?: string; stageCard?: Ask["stageCard"] };
  // A delegated approver sees the decision, not data returned using the requester's privileges.
  const hidePayload = context.operationApproval && context.askedBy !== r.user_id && requester !== context.askedBy;
  return {
    id: r.id,
    ...(context.stageCard ? { stageCard: context.stageCard } : {}), ...(context.steps && { steps: context.steps.taken }),
    runId: r.run_id,
    conversationId: r.conversation_id,
    userId: r.user_id,
    ...(context.answerPolicy && { answerers: context.answerPolicy.users }),
    kind: r.kind,
    question: r.question,
    options: JSON.parse(r.options),
    allowText: !!r.allow_text,
    tool: r.tool,
    args: !hidePayload && r.args ? JSON.parse(r.args) : null,
    status: r.status,
    answer: r.answer,
    choice: r.choice,
    ...(r.choice != null && context.cardPlans?.[r.choice] ? { cardChoice: true } : {}),
    approved: r.approved === null ? null : !!r.approved,
    result: hidePayload && r.result ? (r.result.startsWith("失败：") ? "失败：详情仅向发起人显示" : "详情仅向发起人显示") : r.result,
    consumed: !!r.consumed,
    shownAt: r.shown_at,
    createdAt: r.created_at,
    answeredAt: r.answered_at,
    answeredBy: r.answered_by,
    handler: context.handler ?? null,
    // A flow stage's card is laid out from its stored sections (src/loops/flows/stages/card.ts).
    ui: context.stageCard ? { ...stageCardUi(context.stageCard), ...(r.ui ? (JSON.parse(r.ui) as AskUi) : {}) } : r.ui ? (JSON.parse(r.ui) as AskUi) : null,
    value: r.value ? (JSON.parse(r.value) as Record<string, unknown>) : null,
    askedBy: context.askedBy ?? null,
    toName: context.supervisorTaskId || (context.codeQuestionWorkId && r.answered_by !== "code-owner") ? "助手" : context.toName ?? null,
    lapsed: context.lapsed ?? null,
    ...(context.lapsedAs ? { lapsedAs: context.lapsedAs } : {}),
  };
}

export async function markAskSent(app: App, id: string) {
  await run(app.db, "update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?", now(), id);
}

async function askRow(app: App, id: string): Promise<Row> {
  const r = await one<Row>(app.db, "select * from asks where id = ?", id);
  if (!r) throw new HttpError(404, `没有这个提问：${id}`);
  return r;
}

export async function getAsk(app: App, id: string, requester?: string): Promise<Ask> {
  return toAsk(await askRow(app, id), requester);
}

export async function addressedAsk(app: App, id: string, userId: string): Promise<Ask> {
  const row = await askRow(app, id);
  if (!await addressedTo(app, row, userId)) throw new HttpError(404, "没有这个提问");
  return toAsk(row, userId);
}

export async function listAsks(app: App, opts: { status?: Ask["status"]; conversationId?: string; userId?: string; runId?: string; limit?: number } = {}): Promise<Ask[]> {
  const where = ["json_extract(context, '$.notificationOnly') is not 1"];
  const params: string[] = [];
  if (opts.status) where.push("status = ?") && params.push(opts.status);
  if (opts.conversationId) where.push("conversation_id = ?") && params.push(opts.conversationId);
  if (opts.userId) where.push("(user_id = ? or id in (select ask_id from ask_other_recipients where user_id=?))") && params.push(opts.userId, opts.userId);
  if (opts.runId) where.push("run_id = ?") && params.push(opts.runId);
  return (await seqFilter(await all<Row>(app.db, `select * from asks where ${where.join(" and ")} order by created_at desc limit ${opts.limit ?? 50}`, ...params), async r => !opts.userId || await addressedTo(app, r, opts.userId))).map(r => toAsk(r, opts.userId));
}

/** Channels that show asks (the Feishu bot registers one); `closed` updates what was shown once it is settled. */
type Sink = { show(app: App, ask: Ask): Promise<boolean>; closed?(app: App, ask: Ask): Promise<void>; revised?(app: App, ask: Ask): Promise<void>; suggestionFallbackMs?(app: App, channel: string): number | undefined };
const sinks: Sink[] = [];
export function addAskSink(s: Sink) {
  sinks.push(s); let on = true; return () => { if (on) sinks.splice(sinks.indexOf(s), 1); on = false; };
}

/** The conversation a run belongs to (answers come back there). */
export async function conversationOfRun(app: App, runId: string | null): Promise<string | null> {
  if (!runId) return null;
  const r = await one<{ input: string }>(app.db, "select input from runs where id = ?", runId);
  const input = r ? (JSON.parse(r.input) as { conversationId?: string; threadId?: string }) : {};
  return input.conversationId ?? input.threadId ?? null;
}

export async function createAsk(app: App,
  input: AskAddress & { runId: string | null; conversationId?: string | null; kind?: AskKind; question: string; options?: AskOption[]; allowText?: boolean; tool?: string; args?: Record<string, unknown>; context?: Record<string, unknown>; ui?: AskUi | null },
  beforeSave?: (id: string) => void,
): Promise<Ask> {
  const id = newId("ask");
  const kind = input.kind ?? "question";
  const { recipient, context, others } = await addressAsk(app, input);
  const options = (input.options ?? []).filter((o) => o.label.trim()).slice(0, 6).map((o) => ({ label: o.label.trim().slice(0, OPTION_LABEL_MAX).trimEnd(), ...(o.message?.trim() ? { message: o.message.trim().slice(0, 2000) } : {}), ...(o.style === "default" ? { style: o.style } : {}) }));
  // An agent's newer suggestions replace its older ones in the same conversation.
  const conversationId = input.conversationId !== undefined ? input.conversationId : await conversationOfRun(app, input.runId);
  if (kind === "suggestion" && conversationId && !input.context?.steps) await cancelOpen(app, conversationId, "suggestion");
  beforeSave?.(id); // Register in-memory state before even a polling client can see the card.
  await saveAddressedAsk(app, id, others, () => run(
    app.db,
    "insert into asks(id,run_id,conversation_id,user_id,kind,question,options,allow_text,tool,args,context,ui,status,consumed,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?)",
    id,
    input.runId,
    conversationId,
    recipient,
    kind,
    input.question,
    JSON.stringify(options),
    input.allowText ?? kind !== "suggestion" ? 1 : 0,
    input.tool ?? null,
    input.args ? JSON.stringify(input.args) : null,
    context ? JSON.stringify(context) : null,
    hasUi(input.ui) ? JSON.stringify(input.ui) : null,
    now(),
  ));
  const ask = await getAsk(app, id);
  emitTelemetry(app, "ask.opened", async () => ({ ...await telemetryRunScope(app, ask.runId), userId: ask.userId,
    entity: { kind: "ask", id }, fields: { metrics: { kind: ask.kind }, meta: { title: ask.question } } }));
  if (input.context?.notificationOnly) return ask; // Its notification owns visibility and timing.
  await app.emit({ type: "ask", id, status: "pending", conversationId: ask.conversationId });
  await nudgePlugin(app, ask.conversationId);
  // Suggestions belong under the reply: shown once the run has delivered it (settleAsks / showSuggestions).
  // `held`: something else may settle it within moments (releaseAsk shows it if not); the web lists it meanwhile.
  // `noCard`: never a card of its own; the web lists it and a digest names it (loops/flows/takeover.ts ownerStep).
  if (kind !== "suggestion" && !input.context?.afterReply && !input.context?.held && !input.context?.noCard) { await dbStart(() => show(app, ask)); }
  return ask;
}

/**
 * A card held back when it was asked (`context.held`: whoever is acting on the same thing may settle
 * it first, and a card sent only to be withdrawn a minute later is noise) goes out now, if it still
 * waits. False when it was settled meanwhile or was never held.
 */
export async function releaseAsk(app: App, id: string): Promise<boolean> {
  const changed = (await run(app.db, "update asks set context = json_remove(context, '$.held') where id = ? and status = 'pending' and json_extract(context, '$.held') is not null", id)).changes;
  if (!changed) return false;
  await show(app, await getAsk(app, id));
  return true;
}

/** The pending asks still held back (releaseAsk), oldest first: whoever held them decides when they go out. */
export async function heldAsks(app: App): Promise<(Ask & { held: string })[]> {
  return (await all<Row>(app.db, "select * from asks where status = 'pending' and json_extract(context, '$.held') is not null order by created_at")).map((r) => ({ ...toAsk(r), held: String(JSON.parse(r.context ?? "{}").held) }));
}

/**
 * What became of an ask after it was answered or closed — its handler finished (“已推送到 feature/x”):
 * kept on it and shown on its card, in place of a separate message saying the same.
 */
export async function setAskResult(app: App, id: string, result: string) {
  const changed = (await run(app.db, "update asks set result = ? where id = ? and status != 'pending'", truncate(result, 4000), id)).changes;
  if (changed) await closed(app, await getAsk(app, id));
}

/** Return still-unanswered worker questions to their original conversations on opt-out. */
export async function restoreWorkerQuestions(app: App, taskId: string) {
  const task = (await one<{ thread_id: string }>(app.db, "select thread_id from long_tasks where id=?", taskId))!;
  for (const { id } of await all<{ id: string }>(app.db, `select id from asks where conversation_id=? and status='pending'
    and json_extract(context,'$.handler') in ('supervisor-questions','supervisor-brief','supervisor-ai')`, task.thread_id))
    await cancelAsk(app, id, "本人已退出跟进");
  const rows = await all<{ id: string }>(app.db, `update asks set context=json_remove(context,'$.supervisorTaskId','$.notificationOnly')
    where status='pending' and json_extract(context,'$.supervisorTaskId')=? returning id`, taskId);
  for (const { id } of rows) {
    const ask = await getAsk(app, id);
    await app.emit({ type: "ask", id, status: "pending", conversationId: ask.conversationId });
    await show(app, ask);
  }
}

async function show(app: App, ask: Ask) {
  await app.events.emit("outlet-ask", ask);
  if (!(await run(app.db, "update asks set shown_at = coalesce(shown_at, ?) where id = ? and status = 'pending'", now(), ask.id)).changes) return;
  for (const s of sinks) {
    try {
      if (await s.show(app, ask)) return;
    } catch (e) {
      console.warn(`[omem] 提问 ${ask.id} 发送失败：${(e as Error).message}`);
    }
  }
  // Asked of someone else: only they see it (their Feishu private chat, else their notifications), never the
  // asker's chat. One message: the card says whose assistant asks, a notice beside it would only repeat it.
  if (ask.askedBy) {
    const { notify } = await import("./notify.ts");
    const { nameForOthers } = await import("../../core/users.ts");
    await notify(app, { askId: ask.id, userId: ask.userId, title: `${await nameForOthers(app, ask.askedBy)} 的助手请你回答`, body: truncate(ask.question, 300), link: `#/ui/${ask.id}` });
    return;
  }
  // No card for it: the web shows asks itself; text chats get a numbered list (a number picks);
  // an ask with no conversation is a notification pointing to the web.
  const channel = ask.conversationId ? (await one<{ channel: string }>(app.db, "select channel from conversations where id = ?", ask.conversationId))?.channel : null;
  if (channel && (await import("../channels/registry.ts")).channelOf(app, channel)) {
    const { deliverToThread } = await import("../agent/session/inbox.ts");
    await deliverToThread(app, ask.conversationId!, askText(ask, app), { ask: ask.id });
  } else if (!ask.conversationId && ask.kind !== "suggestion") {
    const { notify } = await import("./notify.ts");
    // The notification leads to the question's own page, where it is answered with its buttons (a
    // notification has no box to reply in, so it does not ask for a reply).
    await notify(app, { askId: ask.id, userId: ask.userId, title: ask.stageCard ? `${ask.stageCard.title} · ${ask.stageCard.itemTitle}` : ask.kind === "approval" ? "有操作等你批准" : "有问题等你回答", body: askNotice(ask), link: ask.stageCard ? `#${ask.stageCard.flowUrl.split("#").at(-1)}` : `#/ui/${ask.id}` });
  }
}

/** Where a person opens one question or view on the web (absolute when the web address is set). */
export function uiLink(app: App, id: string) {
  return webLink(app, `#/ui/${encodeURIComponent(id)}`);
}

/** What a question shows besides its text, as text; a host card with its own `body` only restates the question in its view. */
const shownView = (ask: Ask) => (ask.ui?.view?.length && ask.ui.body === undefined ? `\n${viewText(ask.ui.view)}\n` : "");

/** A question as a notification: what it asks and its choices, answered on its page (`#/ui/<id>`), not by replying. */
export function askNotice(ask: Ask) {
  const head = ask.kind === "approval" ? "需要你批准：" : ask.kind === "question" ? "需要你回答：" : "";
  const opts = ask.kind === "approval" || ask.ui?.fields?.length ? [] : ask.options.map((o) => o.label);
  const how = ask.kind === "approval" ? "打开这条通知，批准或拒绝（可以写理由）。" : ask.ui?.fields?.length ? "打开这条通知填写。" : "打开这条通知回答。";
  return `${head}${ask.question}${shownView(ask)}\n${opts.map((o, i) => `${i + 1}. ${o}`).join("\n")}\n${how}`.replace(/\n{3,}/g, "\n\n").trim();
}

/** An ask as plain text, for chats without buttons; `app` adds the website link to its form. */
export function askText(ask: Ask, app?: App) {
  if (ask.ui?.fields?.length) {
    const view = shownView(ask);
    return `需要你回答：${ask.question}${view}\n要填的：\n${fieldsText(ask.ui.fields)}\n${app ? `在网页上填写：${uiLink(app, ask.id)}\n` : ""}也可以直接回复文字。`.trim();
  }
  const opts = ask.kind === "approval" ? ["批准", "拒绝"] : ask.options.map((o) => o.label);
  const head = ask.kind === "approval" ? "需要你批准：" : ask.kind === "question" ? "需要你回答：" : ask.question ? "" : "下一步可以：";
  const how = ask.kind === "approval" ? "回复“批准”或“拒绝 + 理由”。" : opts.length ? `回复编号选择${ask.handler ? (ask.allowText ? "，要补充就以选项开头接着写（如“" + opts[0] + "，另外……”）" : "") : ask.allowText ? "，或直接写你的回答" : ""}。` : "直接回复即可。";
  const view = shownView(ask);
  return `${head}${ask.question}${view}\n${ask.kind === "approval" ? "" : opts.map((o, i) => `${i + 1}. ${o}`).join("\n")}\n${how}`.replace(/\n{3,}/g, "\n\n").trim();
}

/** Show a finished run's suggestions now (a channel that has just posted the reply calls this). */
export async function showSuggestions(app: App, runId: string) {
  await deliverViews(app, runId);
  for (const r of await all<Row>(app.db, "select * from asks where run_id = ? and (kind = 'suggestion' or json_extract(context, '$.afterReply') = 1) and json_extract(context, '$.noCard') is null and status = 'pending' and shown_at is null order by created_at", runId)) await show(app, toAsk(r));
}

/**
 * Views a run showed (`show`): the web and plugin pages draw them under the reply; other channels
 * get them as text with a link to the drawn one, once the reply has gone out.
 */
/** Channels that draw a view themselves (the Feishu bot posts a card); text otherwise. */
export type ShownView = { id: string; runId: string; conversationId: string; title: string; components: ViewComponent[] };
type ViewSink = (app: App, view: ShownView) => Promise<boolean>;
const viewSinks: ViewSink[] = [];
export function addViewSink(s: ViewSink) {
  viewSinks.push(s); let on = true; return () => { if (on) viewSinks.splice(viewSinks.indexOf(s), 1); on = false; };
}

async function deliverViews(app: App, runId: string) {
  const views = await all<{ id: string; conversation_id: string | null; title: string; components: string }>(app.db, "select id, conversation_id, title, components from ui_views where run_id = ? and delivered_at is null order by created_at", runId);
  for (const v of views) {
    if (!(await run(app.db, "update ui_views set delivered_at = ? where id = ? and delivered_at is null", now(), v.id)).changes) continue;
    const channel = v.conversation_id ? (await one<{ channel: string }>(app.db, "select channel from conversations where id = ?", v.conversation_id))?.channel : null;
    if (!channel || channel === "web" || channel === "cli" || channel.startsWith("plugin:")) continue;
    const shown: ShownView = { id: v.id, runId, conversationId: v.conversation_id!, title: v.title, components: JSON.parse(v.components) };
    let drawn = false;
    for (const s of viewSinks) {
      drawn = await s(app, shown).catch((e: Error) => (console.warn(`[omem] 展示块 ${v.id} 发卡片失败，改发文字：${e.message}`), false));
      if (drawn) break;
    }
    if (drawn) continue;
    const { deliverToThread } = await import("../agent/session/inbox.ts");
    const text = `${shown.title ? `**${shown.title}**\n\n` : ""}${viewText(shown.components)}\n\n[在网页上查看](${uiLink(app, shown.id)})`;
    await deliverToThread(app, v.conversation_id!, text, { view: v.id, viewRunId: runId }).catch((e: Error) => console.warn(`[omem] 展示块 ${v.id} 发送失败：${e.message}`));
  }
}

/** The host's cards about one round of a coding delegation or branch review (review-chain.ts): a newer round, an apply or a discard answers them all. */
export const ROUND_ASKS = ["review-done", "review-plan", "review-escalation", "review-retry"];

/** Host asks of a run settled some other way (the owner acted on the web page): their cards stop taking answers. */
export async function cancelHostAsks(app: App, runId: string, handler: string | string[]) {
  const names = Array.isArray(handler) ? handler : [handler];
  const open = (await all<Row>(app.db, `select * from asks where run_id = ? and status = 'pending' and json_extract(context, '$.handler') in (${names.map(() => "?").join(",")})`, runId, ...names)).map(r => toAsk(r));
  if (!open.length) return;
  await run(app.db, `update asks set status = 'cancelled', answered_at = ? where id in (${open.map(() => "?").join(",")})`, now(), ...open.map((a) => a.id));
  for (const a of open) await closed(app, { ...a, status: "cancelled" });
}

/** Close a still unanswered card. Channels show `result`: who settled it instead and how. */
export async function cancelAsk(app: App, id: string, result?: string) {
  const r = await one<Row>(app.db, "select * from asks where id = ? and status = 'pending'", id);
  if (!r) return;
  if (JSON.parse(r.context ?? "{}").codeQuestionWorkId) {
    await lapseAsk(app, id, result ?? "编码 Agent 已收回这个问题");
    return;
  }
  const changed = await run(app.db, "update asks set status = 'cancelled', answered_at = ?, result = coalesce(?, result) where id = ? and status = 'pending'", now(), result ?? null, id);
  if (changed.changes) await closed(app, { ...toAsk(r), status: "cancelled", ...(result ? { result } : {}) });
}

/**
 * An open ask nobody is going to answer any more (ask-expiry.ts): closed with the reason, so the web
 * stops listing it and its Feishu card turns into a lapsed record without buttons. False when it was
 * no longer open. `as`: the word its card carries in place of “已失效” (Ask.lapsedAs).
 */
export async function lapseAsk(app: App, id: string, reason: string, as?: string) {
  const r = await one<Row>(app.db, "select * from asks where id = ? and status = 'pending'", id);
  if (!r) return false;
  const changed = (await run(app.db, "update asks set status = 'cancelled', answered_at = ?, context = json_set(coalesce(context, '{}'), '$.lapsed', ?, '$.lapsedAs', ?) where id = ? and status = 'pending'", now(), reason, as ?? null, id)).changes;
  if (!changed) return false;
  const ask = await getAsk(app, id), context = JSON.parse(r.context ?? "{}");
  if (ask.handler) await askLapses.get(ask.handler)?.(app, ask, context, reason);
  if (context.codeQuestionWorkId) {
    await wakeWaiters(ask);
    for (const relay of await all<{ id: string }>(app.db, "select id from asks where status='pending' and json_extract(context,'$.codeQuestionId')=?", id)) await lapseAsk(app, relay.id, reason);
  } else await closed(app, ask);
  return true;
}

async function cancelOpen(app: App, conversationId: string, kind: AskKind) {
  const open = (await all<Row>(app.db, "select * from asks where conversation_id = ? and kind = ? and status = 'pending' and json_extract(context,'$.steps') is null", conversationId, kind)).map(r => toAsk(r));
  if (!open.length) return;
  await run(app.db, `update asks set status = 'cancelled', answered_at = ? where id in (${open.map(() => "?").join(",")})`, now(), ...open.map((a) => a.id));
  for (const a of open) await closed(app, { ...a, status: "cancelled" });
}

/** A plugin's page listens to its own events only: tell it a question or view in its session changed. */
export async function nudgePlugin(app: App, conversationId: string | null) {
  if (!conversationId) return;
  const channel = (await one<{ channel: string }>(app.db, "select channel from conversations where id = ?", conversationId))?.channel;
  if (channel?.startsWith("plugin:")) await app.emit({ type: "plugin", plugin: channel.slice("plugin:".length), conversationId });
}

/**
 * A question still waiting, shown again where it was shown. The answer path and old button
 * indices stay the same; a host handler can append one choice it understands.
 */
export async function reviseAsk(app: App, id: string, question: string, addOption?: AskOption, stageCard?: Ask["stageCard"], stageAction?: string, form?: { options: AskOption[]; ui: AskUi; context: Record<string, unknown> }): Promise<Ask> {
  const before = await getAsk(app, id);
  if (before.status !== "pending") throw new HttpError(409, "这个提问已经结束了");
  if (addOption && before.options.length < 6 && !before.options.some(o => o.label === addOption.label))
    await run(app.db, "update asks set question=?,options=? where id=?", question, JSON.stringify([...before.options, addOption]), id);
  else await run(app.db, "update asks set question=? where id=?", question, id);
  if (stageCard) await run(app.db, "update asks set context=json_patch(context,json(?)) where id=?", JSON.stringify({ stageCard, ...(stageAction ? { action: stageAction } : {}) }), id);
  // The whole card replaced (one more thing asked on it): its buttons and fields, and what its handler reads.
  if (form) await run(app.db, "update asks set options=?,ui=?,context=? where id=?", JSON.stringify(form.options), JSON.stringify(form.ui), JSON.stringify({ ...JSON.parse((await askRow(app, id)).context ?? "{}"), ...form.context }), id);
  return redrawAsk(app, id);
}
export async function redrawAsk(app: App, id: string) {
  const ask = await getAsk(app, id);
  await app.emit({ type: "ask", id, status: ask.status, conversationId: ask.conversationId });
  for (const s of sinks) await (ask.status === "pending" ? s.revised : s.closed)?.(app, ask).catch(() => {});
  return ask;
}

async function closed(app: App, ask: Ask) {
  // A cancellation may carry the old question with just its status patched. Waiters need the saved result.
  if (ask.status === "cancelled" && isAwaited(ask.id)) await wakeWaiters(await getAsk(app, ask.id));
  await app.events.emit("outlet-close", ask);
  await app.emit({ type: "ask", id: ask.id, status: ask.status, conversationId: ask.conversationId });
  await nudgePlugin(app, ask.conversationId);
  for (const s of sinks) { dbTurn(() => s.closed?.(app, ask)).catch(() => {}); await dbBegun(); }
}

const waiters = new Map<string, Set<(a: Ask) => unknown>>();
async function wakeWaiters(ask: Ask) {
  for (const done of [...(waiters.get(ask.id) ?? [])]) await done(ask);
}

/** Wait up to `ms` for an answer; marks it consumed when it arrives while waiting. */
export async function waitForAnswer(app: App, id: string, ms: number, requester?: string): Promise<Ask> {
  const first = await getAsk(app, id, requester);
  if (first.status !== "pending") return consume(app, first);
  return new Promise((resolve) => {
    const set = waiters.get(id) ?? new Set();
    waiters.set(id, set);
    const done = async (a: Ask) => {
      if (!set.delete(done)) return;
      clearTimeout(timer);
      if (!set.size) waiters.delete(id);
      const answer = requester && requester === a.askedBy && requester !== a.userId ? await getAsk(app, id, requester) : a;
      resolve(a.status === "pending" ? a : await consume(app, answer));
    };
    const timer = setTimeout(() => dbEvent(async () => done(await getAsk(app, id))), ms);
    set.add(done); // Then a last look: an answer that came since the first one found nobody to tell.
    void dbTurn(async () => { const a = await getAsk(app, id); if (a.status !== "pending") await done(a); }).catch(() => {});
  });
}

async function consume(app: App, a: Ask): Promise<Ask> {
  if (!a.consumed) await run(app.db, "update asks set consumed = 1 where id = ?", a.id);
  return { ...a, consumed: true };
}

/** An agent is inside `wait_answer` for this ask right now. */
export function isAwaited(id: string) {
  return (waiters.get(id)?.size ?? 0) > 0;
}

type Executor = (app: App, ask: Ask, context: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
let executor: Executor | null = null;
/** tools.ts registers how an approved call runs (kept apart to avoid an import cycle). */
export function setApprovalExecutor(e: Executor) {
  executor = e;
}

/**
 * Record an answer: a choice (index into the options), free text, or approve/refuse. Then an
 * agent waiting gets it; a suggestion says its message in the conversation; anything else goes
 * to the conversation as a message once the asking run has ended (`viaMessage`: the owner's own
 * chat message already carried it).
 */
export async function answerAsk(app: App, id: string, input: AnswerInput): Promise<Ask> {
  const row = await askRow(app, id);
  const before = toAsk(row);
  const context = JSON.parse(row.context ?? "{}") as Record<string, unknown>;
  if (Object.entries(input.expect ?? {}).some(([k, v]) => context[k] !== v)) throw new HttpError(409, CHANGED_ASK);
  if (context.steps) return takeGroupStep(app, id, input);
  if (context.codeQuestionWorkId && input.by !== "code-assistant" && input.by !== "code-owner")
    throw new HttpError(403, "这个提问交给了发起编码交办的助手");
  const off = disabledAskModule(before.handler);
  if (off && (before.status === "pending" || before.lapsedAs === "模块已关闭")) {
    await lapseAsk(app, id, `模块 ${off} 已关闭`, "模块已关闭");
    throw new HttpError(409, `模块 ${off} 已关闭，这张卡不能再回答`);
  }
  const scope = before.handler && askHandlers.get(before.handler)?.scope;
  if (scope) return scope(app, context, async () => recordAnswer(app, await getAsk(app, id), context, { ...input, deferEffects: false }));
  return recordAnswer(app, before, context, input);
}

async function recordAnswer(app: App, before: Ask, context: Record<string, unknown>, input: AnswerInput): Promise<Ask> {
  const id = before.id;
  if (before.status !== "pending") throw new HttpError(409, before.status === "cancelled" ? "这个提问已经失效了" : "这个提问已经回答过了");
  const option = input.choice !== undefined && input.choice !== null ? before.options[input.choice] : undefined;
  if (input.choice !== undefined && input.choice !== null && !option) throw new HttpError(400, "没有这个选项");
  const text = input.text?.trim() || null;
  const fields = before.ui?.fields;
  // A question shown with an interactive page takes what the page hands in (omem.submit), as it is.
  const pageAsk = !fields?.length && !!before.ui?.view?.some((c) => c.type === "page");
  if (input.value && !fields?.length && !pageAsk) throw new HttpError(400, "这个提问没有要填的字段");
  if (input.value && pageAsk && JSON.stringify(input.value).length > 20_000) throw new HttpError(400, "交回的值太大（最多 20000 字符）");
  const value = input.value && fields ? normalizeAnswers(fields, input.value) : input.value && pageAsk ? input.value : null;
  if (before.kind === "question" && !option && !text && !value) throw new HttpError(400, "回答不能为空");
  if (before.kind === "suggestion" && !option && !text) throw new HttpError(400, "写下要它做的再提交，或选一个建议");
  const approved = before.kind === "approval" ? !!input.approved : null;
  const answer = value && fields
    ? [summarizeAnswers(fields, value as Parameters<typeof summarizeAnswers>[1]), text ? `补充：${text}` : ""].filter(Boolean).join("\n")
    : value
      ? text ?? truncate(JSON.stringify(value), 2000)
      : [option?.label, text].filter(Boolean).join("：") || null;
  const handler = before.handler ? askHandlers.get(before.handler) : undefined;
  await handler?.guard?.(app, before, context, input.by, { ...before, answer, choice: option ? input.choice! : null, answeredBy: input.by }, input.viaCommandCard);
  if (handler?.prepare) await handler.prepare(app, before, context, input.by, { ...before, answer, value, choice: option ? input.choice! : null, answeredBy: input.by });
  const planned = context.cardPlans ? (await import("./actions/options.ts")).cardChoice(context, input.choice, text, input.viaMessage) : undefined;
  const action = planned ?? (before.handler ? askActions.get(before.handler) : undefined);
  const changed = await tx(app.db, async () => {
    if ((await getAsk(app, id)).status !== "pending") throw new HttpError(409, "这个提问已经处理过了");
    await requireAnswerer(app, context, input.by);
    const answered = { ...before, status: "answered" as const, answer, value, choice: option ? input.choice! : null, approved, answeredBy: input.by };
    const result = await action?.(app, answered, context) ?? await handler?.commit?.(app, answered, context);
    return (await run(
      app.db,
      "update asks set status = 'answered', answer = ?, value = ?, choice = ?, approved = ?, answered_at = ?, answered_by = ?, consumed = ?, result = coalesce(?, result) where id = ? and status = 'pending'",
      answer,
      value ? JSON.stringify(value) : null,
      option ? input.choice! : null,
      approved === null ? null : approved ? 1 : 0,
      now(),
      input.by,
      // Claim a host answer before its deferred handler runs, so settleAsks cannot send it to the agent.
      action || handler || input.viaMessage || before.kind === "suggestion" ? 1 : 0,
      result ?? null,
      id,
    )).changes;
  });
  if (!changed) throw new HttpError(409, "这个提问已经回答过了");
  emitTelemetry(app, "ask.answered", async () => ({ ...await telemetryRunScope(app, before.runId), userId: before.userId,
    entity: { kind: "ask", id }, fields: { metrics: { kind: before.kind, approved }, meta: { title: before.question } } }));
  try { await noteChoices(app, await getAsk(app, id), context); } catch (e) { console.warn(`[omem] 提问 ${id} 的取舍没有记下：${(e as Error).message}`); }
  // Persist and acknowledge a channel click before running effects that may block on Git.
  const finish = async (): Promise<Ask> => {
    // An approval the host handles itself (a command held by the command rules) has no tool to run.
    if (before.kind === "approval" && executor && !before.handler && (approved || context.operationApproval)) {
      const r = await Promise.resolve().then(async () => {
        await requireAnswerer(app, context, input.by);
        const { answerPolicy, ...snapshot } = context;
        return executor!(app, await getAsk(app, id, before.askedBy ?? undefined), snapshot);
      }).catch((e: Error) => ({ text: e.message, isError: true }));
      await run(app.db, "update asks set result = ? where id = ?", `${r.isError ? "失败：" : ""}${truncate(forOwner(r.text), 4000)}`, id);
    }
    const ask = await getAsk(app, id);
    if (!context.notificationOnly) await closed(app, ask);
    if (planned) { if (context.notificationOnly) await closed(app, ask); await wakeWaiters(ask); return ask; }
    if (action) return ask;
    if (handler) {
      await handler.handle(app, ask, context);
      const settled = await getAsk(app, id);
      if (context.notificationOnly) await closed(app, settled);
      return settled;
    }
    if (ask.kind === "suggestion") {
      if (ask.conversationId && !input.viaMessage) {
        const { receive } = await import("../agent/session/inbox.ts");
        // A picked step with the owner's own words after it says both.
        const said = option ? [option.message ?? option.label, text].filter(Boolean).join("\n") : text ?? answer ?? "";
        await receive(app, { conversationId: ask.conversationId, text: said, userId: ask.userId, fromAsk: true });
      }
      return ask;
    }
    if (isAwaited(id)) await wakeWaiters(ask);
    else if (!context.codeQuestionWorkId && !ask.consumed && !await runActive(app, ask.runId)) await deliverAnswer(app, ask);
    return getAsk(app, id);
  };
  if (input.deferEffects && !action) {
    setTimeout(() => void dbAfter(() => finish()).catch((e) => dbAfter(async () => {
      console.warn(`[omem] 卡片回答 ${id} 后续处理失败`, e);
      await run(app.db, "update asks set result = ? where id = ?", `失败：${truncate(String(e instanceof Error ? e.message : e), 4000)}`, id);
      await closed(app, await getAsk(app, id));
    })), 50);
    return getAsk(app, id);
  }
  return finish();
}

async function runActive(app: App, runId: string | null) {
  if (!runId) return false;
  const s = (await one<{ status: string }>(app.db, "select status from runs where id = ?", runId))?.status;
  return s === "running" || s === "queued";
}

/** What a person has put into a question without sending it yet (an interactive page's draft). */
export async function saveDraft(app: App, id: string, userId: string, draft: unknown) {
  await withinTx(app.db, async () => {
    const ask = await getAsk(app, id);
    if (ask.userId !== userId) throw new HttpError(404, "没有这个提问");
    if (ask.status !== "pending") throw new HttpError(409, "这个提问已经处理过了");
    const json = JSON.stringify(draft ?? null);
    if (json.length > 20_000) throw new HttpError(400, "草稿太大（最多 20000 字符）");
    await run(app.db, "update asks set draft = ? where id = ?", json, id);
  });
}

export async function draftOf(app: App, id: string) {
  const r = await one<{ draft: string | null }>(app.db, "select draft from asks where id = ?", id);
  return r?.draft ? JSON.parse(r.draft) : null;
}

/** How an answer reads for the agent. */
export function describeAnswer(a: Ask): string {
  const who = a.toName ?? "本人";
  if (a.status === "pending") return `${who}还没回答（${a.id}）。`;
  if (a.status === "cancelled") return a.lapsed ? `提问 ${a.id} 已失效：${a.lapsed}。` : `提问 ${a.id} 已失效（本人已经在对话里接着说了）。`;
  if (a.kind === "approval")
    return a.approved
      ? `${who}批准了 ${a.tool}${a.answer ? `（附言：${a.answer}）` : ""}。执行结果：${a.result ?? "（无）"}`
      : `${who}拒绝了 ${a.tool}${a.answer ? `，理由：${a.answer}` : "（没有说理由）"}。按理由调整做法，不要换个方式绕过。`;
  if (a.cardChoice) return `本人已确认卡上的操作，由宿主执行，请勿重复调用。${a.result ?? ""}`;
  if (a.value) return `${who}${a.ui?.fields?.length ? "填好了" : "在交互页里选好了"}「${truncate(a.question, 80)}」：\n${a.answer ?? ""}\n结构化的值：${truncate(JSON.stringify(a.value), 4000)}`;
  return `${who}回答了「${truncate(a.question, 80)}」：${a.answer ?? "（空）"}`;
}

/** An answer as a person reads it in a notification: what was said and what came of it, without the tool's name or the structured value an agent gets (`describeAnswer`). */
function answerInWords(a: Ask): string {
  const q = `问的是「${truncate(a.question.trim(), 200)}」`;
  if (a.kind === "approval") {
    const note = a.answer ? `${a.approved ? "附言" : "理由"}：${a.answer}` : "";
    const result = a.approved && a.result ? `结果：${truncate(forOwner(a.result), 600)}` : "";
    return [`${q}，${a.approved ? "已批准" : "没有批准"}。`, note, result].filter(Boolean).join("\n");
  }
  return `${q}\n回答：${a.answer?.trim() || "（空）"}`;
}

/** What an answered question's card says when the task that asked has ended and cannot pick the answer up. */
const DEAD_END = "回答记下了。提问的任务已经结束，需要接着做时在对话里说一声。";

/** An answer nobody waited for: a message in the conversation, so the next turn has it. */
async function deliverAnswer(app: App, ask: Ask) {
  // The run can end while answerAsk is still closing the card. Only one of them delivers the answer.
  const claim = async () => (await run(app.db, "update asks set consumed=1 where id=? and consumed=0", ask.id)).changes;
  if (ask.answeredBy === "supervisor" && ask.runId) {
    const { getRun } = await import("../agent/run/runs.ts");
    const worker = await getRun(app, ask.runId);
    const code = worker.input.helperOf ?? worker.input.codeRunId ?? (worker.kind === "code" ? worker.id : null);
    if (typeof code === "string" || worker.kind === "agent") {
      const { workNote } = await import("../../loops/coding/code-loop.ts");
      const { resumeAgentAfterSupervisorAnswer } = await import("../../context/work/agent-work.ts");
      if (typeof code !== "string") {
        await withinTx(app.db, async () => {
          if (await claim())
            await resumeAgentAfterSupervisorAnswer(app, worker, describeAnswer(ask));
        });
      } else if (await claim()) {
        try { await workNote(app, code, describeAnswer(ask), "supervisor"); }
        catch (e) {
          await run(app.db, "update asks set consumed=0 where id=?", ask.id);
          throw e;
        }
      }
      return;
    }
  }
  if (ask.askedBy && ask.askedBy !== ask.userId) ask = await getAsk(app, ask.id, ask.askedBy);
  if (!await claim()) return;
  if (!ask.conversationId) {
    // A background agent asked and ended before the answer came: it starts again with the answer as its next step.
    const { createRun, getRun } = await import("../agent/run/runs.ts");
    let prev;
    try { prev = ask.runId ? await getRun(app, ask.runId) : null; } catch { prev = null; }
    const input = (prev?.input ?? {}) as { spec?: string; task?: string; triggers?: unknown; moreTriggers?: unknown; resumeSessionId?: unknown };
    if (prev && prev.kind === "agent" && input.spec) {
      const { triggers: _t, moreTriggers: _m, resumeSessionId: _s, ...rest } = input;
      const task = ["# 本人的回答", "", `${describeAnswer(ask)}\n你（运行 ${prev.id}）问完就结束了，现在按这个回答接着把事情做完。之前的过程用 read_run 读运行 ${prev.id}。`, "", "# 原来的任务", "", input.task ?? ""].join("\n");
      await createRun(app, { kind: "agent", spaceId: prev.spaceId, title: `${input.spec}：按本人的回答接着做`, input: { ...rest, task, resumeFromRun: prev.id }, parentId: prev.parentId, lane: prev.lane, userId: ask.askedBy ?? ask.userId });
      return;
    }
    const { notify } = await import("./notify.ts");
    const to = ask.askedBy ?? ask.userId;
    // Whoever answered just did so on the question's own card (or page): what came of it is written
    // there, and the notification is only a record on the web. Someone else's answer is news to the asker.
    const own = to === ask.userId && (!ask.answeredBy || ask.answeredBy === ask.userId);
    if (own && !ask.result) {
      await run(app.db, "update asks set result = ? where id = ? and result is null", DEAD_END, ask.id);
      await closed(app, await getAsk(app, ask.id));
    }
    const { findUser, nameForOthers } = await import("../../core/users.ts");
    const who = ask.answeredBy && await findUser(app, ask.answeredBy) ? await nameForOthers(app, ask.answeredBy) : ask.toName ?? await nameForOthers(app, ask.userId);
    const did = ask.kind === "approval" ? (ask.approved ? "批准了" : "没有批准") : "回答了";
    await notify(app, {
      userId: to,
      title: own ? "已记下你的回答" : `${who} ${did}「${truncate(ask.question.trim().split("\n")[0], 40)}」`,
      body: `${answerInWords(ask)}\n\n提问的任务已经结束；需要接着做时在对话里说一声。`,
      link: ask.runId ? `#/runs/${ask.runId}` : null,
      ...(own ? { urgency: "silent" as const } : {}),
    });
    return;
  }
  const { receive } = await import("../agent/session/inbox.ts");
  // Someone else's answer comes into the asker's conversation as the asker's turn.
  await receive(app, { conversationId: ask.conversationId, text: `[回答] ${describeAnswer(ask)}`, userId: ask.askedBy ?? ask.userId, fromAsk: true });
}

/**
 * A run ended: answers that came in while it was working go to its conversation, and its
 * suggestions are shown — after a moment, so a channel posting the reply itself goes first.
 */
export const LARK_SUGGESTION_FALLBACK_MS = 60_000;
export async function settleAsks(app: App, runId: string) {
  for (const r of await all<Row>(app.db, "select * from asks where run_id = ? and kind != 'suggestion' and status = 'answered' and consumed = 0 and json_extract(context,'$.codeQuestionWorkId') is null", runId)) await deliverAnswer(app, toAsk(r));
  const channel = (await one<{ channel: string }>(app.db, "select c.channel from conversations c join runs r on c.id = json_extract(r.input, '$.conversationId') where r.id = ?", runId))?.channel;
  // The instance declares how long its reply can take; during migration its old outlet can declare it.
  const fallbackMs = channel ? (await import("../channels/registry.ts")).channelOf(app, channel)?.suggestionFallbackMs
    ?? sinks.map(s => s.suggestionFallbackMs?.(app, channel)).find(ms => ms != null) : undefined;
  const t = setTimeout(() => void dbAfter(() => showSuggestions(app, runId)).catch(() => {}), fallbackMs ?? 4000);
  t.unref();
}

/**
 * The owner wrote in a conversation with open asks. A bare number picks that option of the
 * newest one with options; an approval needs a clear 批准/拒绝; otherwise the message answers an
 * open question, and open suggestions lapse (the owner went another way). Returns true when the
 * message was taken as an answer by an agent waiting for it, so it must not start another turn.
 *
 * Questions the host acts on (`context.handler`: start a round, apply, confirm a plan) are not
 * answered by whatever the owner writes next — that is usually meant for the assistant. They take
 * a bare number or a message that starts with one of their options (“按评审修改，另外……”).
 */
export async function answerFromMessage(app: App, conversationId: string, text: string, userId: string): Promise<boolean> {
  const taken = await takeAnswer(app, conversationId, text, userId);
  // Earlier questions nobody waits for any more lapse: the owner went on (ask-expiry.ts).
  const { lapseAfterMessage } = await import("./ask-expiry.ts");
  await lapseAfterMessage(app, conversationId, userId);
  return taken;
}

async function takeAnswer(app: App, conversationId: string, text: string, userId: string): Promise<boolean> {
  const open = (await all<Row>(app.db, "select * from asks where conversation_id = ? and user_id = ? and status = 'pending' and shown_at is not null order by created_at desc", conversationId, userId)).filter(r => !json<{ plan?: unknown }>(r.context, {}).plan).map(r => toAsk(r));
  if (!open.length) return false;
  const pick = /^\s*(\d{1,2})\s*[.。、)）]?\s*$/.exec(text);
  if (pick) {
    const a = open.find((x) => x.options.length && x.kind !== "approval");
    const i = Number(pick[1]) - 1;
    // A bare number means nothing to an agent: the picked option itself is what gets delivered.
    if (a && a.options[i]) {
      await answerAsk(app, a.id, { choice: i, by: userId });
      return true;
    }
  }
  let taken = false;
  for (const a of open) {
    if (a.kind === "approval") {
      const m = /^\s*(批准|同意|可以|允许|拒绝|不行|不同意|不要)[，,。:：\s]*([\s\S]*)$/.exec(text);
      if (!m || taken) continue;
      taken = isAwaited(a.id);
      await answerAsk(app, a.id, { approved: /^(批准|同意|可以|允许)$/.test(m[1]), text: m[2], by: userId, viaMessage: !taken });
      if (taken) return true;
      taken = true;
    } else if (a.kind === "question" && !taken && a.handler) {
      const t = text.trim();
      const i = a.options.findIndex((o) => t === o.label || (t.startsWith(o.label) && /^[，,。:：\s]/.test(t.slice(o.label.length))));
      if (i < 0) continue;
      await answerAsk(app, a.id, { choice: i, text: t.slice(a.options[i].label.length).replace(/^[，,。:：\s]+/, ""), by: userId });
      return true;
    } else if (a.kind === "question" && !taken) {
      const awaited = isAwaited(a.id);
      await answerAsk(app, a.id, { text, by: userId, viaMessage: !awaited });
      if (awaited) return true;
      taken = true;
    }
  }
  await cancelOpen(app, conversationId, "suggestion");
  return false;
}
