import { seqFlatMap } from "../../../../core/seq.ts";
import { plainLabel, viewReferences } from "./card-links.ts";
import { prefetchLarkPositions } from "../../../../kernel/channels/citations.ts";
import { attachShareMessage } from "../../../../kernel/identity/shares.ts";
import { larkOutputRecalled, recallSentOutput } from "./recall-outputs.ts";
import { askUrgency } from "../../../../kernel/asks/ask-urgency.ts";
import { briefParts } from "../../../../loops/supervise/brief.ts";
import { addAskSink, addViewSink, answerAsk, getAsk, isImmediateAsk, LARK_SUGGESTION_FALLBACK_MS, markAskSent, type Ask } from "../../../../kernel/asks/asks.ts";
import { cardImages, viewCardBlocks, viewColor, viewFullyDrawn, viewSummary, viewTarget, type CardImage } from "./lark-ui.ts";
import { fieldsText, normalizeAnswers, type Tone, type UiField } from "../../../../kernel/asks/ui-blocks.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, dbTurn } from "../../../../core/db.ts";
import { deliveryPlan, inQuietHours } from "../../../../kernel/asks/notify.ts";
import { HttpError, localStamp, truncate } from "../../../../core/util.ts";
import { nameForOthers, OWNER, userName } from "../../../../core/users.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { resolveCitationsSync } from "../../../../kernel/channels/common.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { bindInteraction, buildCard, buttonRows, cardMentions, cardText, closeInteraction, decidedBlocks, decidedColor, getInteraction, larkOwnerOpenId, larkPrivateChat, mentionInCard, recordInteraction, resultSummary, sendEphemeral, sendLark, textWidth, updateLarkCard, type CardBlock, type CardButton, type CardField, type CardSpec, type Target } from "../messages/lark-send.ts";
import { botOfChannel } from "../bot-context.ts";
import { getTask } from "../../../../loops/coding/tasks/code-tasks.ts";
import type { ChatAddress } from "../../../../kernel/channels/contract.ts";
import { askRenderers, type AskRenderOptions } from "./renderers/index.ts";
import { larkUiLink } from "../ui-link.ts";
import { sourceBlocks, type GroupAccess } from "./ask-source.ts";

/**
 * Asks in Feishu: a card in the conversation's chat or topic (or the person's private chat with
 * the bot when the ask has no Feishu conversation). Options are buttons; a text box takes a free
 * answer or a refusal's reason. Answered anywhere, the card turns into a record of the answer.
 */
const TITLE: Record<Ask["kind"], string> = { question: "需要你回答", approval: "需要你批准", suggestion: "" };
/**
 * How long a card click waits for its answer before Feishu is told it is being handled (its limit is
 * about 3 s). Shorter than the whole callback's CALLBACK_WAIT_MS (lark-actions.ts), so a slow answer still
 * comes back with the updated card instead of a bare toast.
 */
export const ANSWER_WAIT_MS = 800;

function button(text: string, name: string, kind: "primary" | "danger" | "default", inForm: boolean, value: string): Record<string, unknown> {
  return inForm
    ? { tag: "button", name, text: { tag: "plain_text", content: text }, type: kind, form_action_type: "submit" }
    : { tag: "button", name, text: { tag: "plain_text", content: text }, type: kind, behaviors: [{ type: "callback", value: { action: value } }] };
}
const row = (buttons: Record<string, unknown>[]) => ({ tag: "column_set", flex_mode: "flow", columns: buttons.map((b) => ({ tag: "column", width: "auto", elements: [b] })) });

/** An option label that fits on its button on a phone (eight CJK characters). */
const SHORT = 16;

/** A long option: its full text, numbered, wrapping beside the button that picks it. */
function optionRow(label: string, i: number, inForm: boolean, suggestion: boolean, kind: "primary" | "default") {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: [
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [{ tag: "markdown", content: `**${i + 1}.** ${cardText(label)}` }] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [button(suggestion ? "继续" : "选择", `opt_${i}`, kind, inForm, `ask:${i}`)] },
    ],
  };
}

/**
 * One layout for all of a card's options: short ones are buttons in rows that fit a phone; when any
 * is too long for a button, every option is a numbered line with its own button, in order.
 */
function optionRows(ask: Ask, left = ask.options.map((o, i) => ({ o, i }))) {
  const inForm = withText(ask);
  const short = left.every(({ o }) => textWidth(o.label) <= SHORT && !/[\r\n]/.test(o.label));
  // The first option is the highlighted one, unless it asks to be quiet (AskOption.style).
  const kind = (o: Ask["options"][number], i: number) => o.style ?? (i === 0 ? "primary" : "default");
  if (!short) return left.map(({ o, i }) => optionRow(o.label, i, inForm, ask.kind === "suggestion", kind(o, i)));
  return buttonRows(left.map(({ o, i }) => ({ text: o.label, button: button(o.label, `opt_${i}`, kind(o, i), inForm, `ask:${i}`) })));
}

/** Next-step suggestions always take the owner's own words too: a box under the buttons (or instead of them). */
const withText = (ask: Ask) => !ask.steps && (ask.allowText || ask.kind === "suggestion");

/** 贴在群里的下一步（kernel/asks/group/steps.ts）：点过的写谁点的，没点的留着按钮。 */
async function stepsCard(app: App, ask: Ask, steps: NonNullable<Ask["steps"]>) {
  const taken = await seqFlatMap(ask.options, async (o, i) => steps[i] ? [`✓ ${cardText(o.label)}　${cardText(await nameForOthers(app, steps[i].by))} · ${localStamp(steps[i].at, app.config.timezone)}`] : []);
  const left = ask.options.map((o, i) => ({ o, i })).filter(({ i }) => !steps[i]);
  const open = ask.status === "pending" && left.length > 0;
  const card = buildCard({ blocks: [
    { markdown: ask.question ? cardText(ask.question) : "**下一步**" },
    ...(taken.length ? [{ markdown: taken.join("\n") }] : []),
    ...(ask.status === "cancelled" ? [{ note: `没点的不能再点：${ask.lapsed ?? "已过期"}` }] : []),
  ] });
  if (open) (card.body as { elements: unknown[] }).elements.push(...optionRows(ask, left),
    ...(buildCard({ blocks: [{ note: "群里的 omem 成员都能点，按点的人的权限做，每个只做一次。" }] }).body as { elements: unknown[] }).elements);
  return card;
}

/** A question that lists several points to answer (1. … 2. …, ①②) gets a box for several lines. */
const manyPoints = (question: string) => (question.match(/^\s*(?:\d+\s*[.、．)）]|[①-⑩])/gm) ?? []).length >= 2;

/** Shown open on a card; what is past it goes into a closed fold. */
const OPEN = 1200;

/**
 * A question in sections (src/loops/supervise/brief.ts): what is asked first, in bold, then the sections that
 * fit on a phone screen; the rest is folded, never cut.
 */
async function briefBlocks(app: App, text: string, head = "", rest?: { title: string; markdown: string }): Promise<CardBlock[]> {
  const { lead, body } = briefParts(text);
  const open: string[] = [], folded: string[] = [];
  for (const p of body ? body.split(/\n\s*\n/) : []) (open.join("\n\n").length + p.length <= OPEN && !folded.length ? open : folded).push(p);
  const leadLine = !body || lead.startsWith("**") ? lead : `**${lead}**`;
  return [
    { markdown: await resolveCitationsSync(app, [head, leadLine, ...open].filter(Boolean).join("\n\n")) },
    ...(folded.length ? [{ fold: { title: "更多情况", markdown: await resolveCitationsSync(app, folded.join("\n\n")) } }] : []),
    ...(rest ? [{ fold: { title: rest.title, markdown: await resolveCitationsSync(app, rest.markdown) } }] : []),
  ];
}

function comparisonLink(app: App, ask: Ask, markdown: string): string {
  if (ask.handler !== "behavior-change") return markdown;
  const { web, target } = larkUiLink(app, ask.id);
  return web === target ? markdown : markdown.replace(`[看完整对照](${web})`, `[看完整对照](${target})`);
}

/** A decision needs its question up front; the investigation stays in the run and a closed fold. */
async function questionBlocks(app: App, ask: Ask): Promise<CardBlock[]> {
  // A host card with its own layout (a flow stage, a design): its body instead of the question's text.
  if (ask.ui?.body !== undefined) return ask.ui.body.trim() ? [{ markdown: await resolveCitationsSync(app, comparisonLink(app, ask, ask.ui.body)) }] : [];
  const row = await one<{ context: string | null }>(app.db, "select context from asks where id = ?", ask.id);
  const ctx = JSON.parse(row?.context ?? "{}") as { handler?: string; workId?: string; seq?: number };
  if (ctx.handler !== "code-task" || !ctx.workId || !ctx.seq) return ask.question ? await briefBlocks(app, ask.question) : [];
  const task = await getTask(app, ctx.workId, ctx.seq);
  const base = (app.config.webUrl || app.baseUrl).replace(/\/$/, "");
  const asked = task.question ?? "";
  const record = ask.question.startsWith(asked) ? ask.question.slice(asked.length).trim() : ask.question;
  return [
    ...await briefBlocks(app, asked || ask.question, `T${task.seq} · ${cardText(truncate(task.title, 60))}`, record ? { title: "这一项要做的和处理记录", markdown: record } : undefined),
    ...(base ? [{ markdown: `[查看修改项、评审和修复记录](${base}/#/runs/${encodeURIComponent(ctx.workId)})` }] : [{ note: `完整记录：运行 ${ctx.workId} · T${task.seq}` }]),
  ];
}

/**
 * The card's header: a host card's own head (what it is about, what it belongs to, its state as a tag,
 * the header coloured by that state), or the kind of question as the title.
 */
function header(ask: Ask, title?: string): Pick<CardSpec, "title" | "subtitle" | "color" | "tag" | "summary"> {
  const h = ask.ui?.head;
  if (!h) return ask.kind === "suggestion" ? {} : { title: title ?? TITLE[ask.kind], color: ask.kind === "approval" ? "orange" : "blue" };
  return {
    title: h.title || title || TITLE[ask.kind] || "需要你",
    ...(h.subtitle ? { subtitle: truncate(h.subtitle, 80) } : {}),
    ...(h.tag ? { tag: h.tag } : { color: ask.kind === "approval" ? "orange" : "blue" }),
    summary: truncate([h.tag?.text, h.title, h.subtitle].filter(Boolean).join(" · "), 60),
  };
}

/**
 * `mention`: the person who has to answer, in the posting bot's ids; @-ed at the top of a card posted
 * in a group (only while it waits for them). `images`: the uploaded images of its view (`cardImages`).
 */
export async function askCard(app: App, ask: Ask, opts: AskRenderOptions & { groupAccess?: GroupAccess } = {}): Promise<Record<string, unknown>> {
  const handlerRenderer = ask.handler ? askRenderers.get(ask.handler) : undefined;
  const purpose = handlerRenderer ? null : (await one<{ purpose: string | null }>(app.db, "select json_extract(context, '$.purpose') purpose from asks where id = ?", ask.id))?.purpose;
  const renderer = handlerRenderer ?? (purpose ? askRenderers.get(purpose) : undefined);
  if (renderer) return await renderer(app, ask, opts);
  if (ask.steps) return stepsCard(app, ask, ask.steps);
  if (ask.status !== "pending") return answeredCard(app, ask);
  const blocks: CardBlock[] = ask.handler === "credential-confirm" ? [{ markdown: cardText(ask.question) }] : await questionBlocks(app, ask);
  // The asking turn's answer, when it only said again what the card says (foldIntoAsk): kept, folded.
  if (opts.note) blocks.push({ fold: { title: "这一轮的说明", markdown: await resolveCitationsSync(app, truncate(opts.note, 6000)) } });
  // Lending the owner's account is the host's question (credential-confirm.ts): the answer is not handed to the asker.
  // Asked for someone else: who, and the way into the group and the conversation it came from (ask-source.ts).
  const from = await sourceBlocks(app, ask, opts.groupAccess);
  if (from) blocks.unshift(...from);
  else if (ask.askedBy && ask.handler !== "credential-owner-write") blocks.unshift({ note: `${cardText(await nameForOthers(app, ask.askedBy))} 的助手替 ta 问你，回答会交给 ta。` });
  // What the agent showed with the question comes first, as text (docs/v2/kernel/interactive-ui.md).
  if (ask.ui?.view?.length) {
    // An interactive page is used on the web: the card only links to the question's page.
    const { target: link } = larkUiLink(app, ask.id);
    const web = /^https?:/.test(link);
    blocks.push(...await viewCardBlocks(app, ask.ui.view, { linked: web, images: opts.images, cite: { runId: ask.runId, directOnly: true } }));
    if (web && ask.ui.view.some((c) => c.type === "page")) blocks.push({ buttons: [{ text: "打开交互页", url: link, style: "primary" }] });
  }
  // Pages to open are a line of links, kept apart from the buttons that answer.
  if (ask.ui?.links?.length) blocks.push({ element: { tag: "markdown", content: ask.ui.links.map((l) => `[${cardText(l.text)} →](${l.url})`).join("　　"), text_size: "notation" } });
  const at = ask.kind === "suggestion" ? "" : cardMentions([opts.mention]);
  if (at) {
    const first = blocks[0];
    if (first && "markdown" in first) blocks[0] = { markdown: `${at} ${first.markdown}` };
    else blocks.unshift({ markdown: at });
  }
  // Buttons that do something else than answer (ui.actions): under what answers, never inside its form.
  const side: CardButton[] = (ask.ui?.actions ?? []).map((a) => ({ text: a.text, value: a.action }));
  // A form is filled in on the web page of the question; a reply in the chat still answers it.
  if (ask.ui?.fields?.length) {
    const { target: link } = larkUiLink(app, ask.id);
    const web = /^https?:/.test(link);
    // Fields a card can hold are filled in right here; the rest is filled in on the web page.
    const fields = cardFields(ask.ui.fields);
    const base = blocks.length;
    if (fields) {
      const picks = ask.ui.fields.filter((f): f is Extract<UiField, { type: "pick" }> => f.type === "pick");
      for (const p of picks) blocks.push({ markdown: `**${cardText(p.label)}**\n${cardText(truncate(fieldsText([p]).split("\n").slice(1).join("\n"), 2000))}` });
      if (ask.allowText) fields.push({ type: "input", name: "text", label: "补充说明（可不填）", multiline: true });
      const approval = ask.kind === "approval";
      blocks.push({ form: { name: "ask", fields, submit: ask.ui.submitLabel || (approval ? "批准" : "提交"),
        ...(approval && { submitName: "approve", also: [{ text: "拒绝", name: "reject" }] }) } });
      if (web || side.length) blocks.push({ buttons: [...(web ? [{ text: "在网页上填写", url: link }] : []), ...side] });
      const card = buildCard({ ...header(ask, opts.title), blocks });
      if (JSON.stringify(card).length <= CARD_FORM_MAX) return card;
      blocks.length = base;
    }
    // Too much for a card: just the link. Without a web address the fields are listed to answer in text.
    if (web) blocks.push({ buttons: [{ text: "打开填写", url: link, style: "primary" }, ...side] }, { note: "也可以直接回复文字。" });
    else blocks.push({ markdown: `要填的：\n${cardText(truncate(fieldsText(ask.ui.fields), 3000))}` }, { note: "在 omem 网页上填写，或直接回复文字（设置 → 设备 填网页地址后这里会有链接）。" }, ...(side.length ? [{ buttons: side }] : []));
    return buildCard({ ...header(ask, opts.title), blocks });
  }
  const stage = ask.stageCard;
  const card = buildCard({ ...header(ask, opts.title), blocks });
  const elements = (card.body as { elements: unknown[] }).elements;
  const choices = ask.kind === "approval" ? [row([button("批准", "approve", "primary", ask.allowText, "approve"), button("拒绝", "reject", "danger", ask.allowText, "reject")])] : optionRows(ask);
  if (withText(ask)) {
    const lines = !!stage || ask.kind === "question" && manyPoints(ask.question);
    const placeholder = ask.kind === "approval" ? "理由或附言（可不填）" : ask.kind === "suggestion" ? "也可以写你要它做的，或在选的项后面补充" : lines ? "可以整体回答，也可以按编号逐条写" : ask.options.length ? "也可以写别的回答" : "你的回答";
    elements.push({
      tag: "form",
      name: "ask",
      vertical_spacing: "8px",
      elements: [
        ...(ask.kind === "approval" ? [] : choices),
        { tag: "input", name: "text", width: "fill", placeholder: { tag: "plain_text", content: placeholder }, ...(lines ? { input_type: "multiline_text", rows: 3, auto_resize: true, max_rows: 8 } : {}) },
        ...(ask.kind === "approval" ? choices : ask.kind === "question" && (!stage || stage.textAction) ? [row([button(stage?.textAction || (ask.options.length ? "用文字回答" : "回答"), "answer", ask.options.length ? "default" : "primary", true, "")])] : ask.kind === "suggestion" ? [row([button("按我写的做", "answer", "default", true, "")])] : []),
      ],
    });
  } else elements.push(...choices);
  if (side.length) elements.push(...(buildCard({ blocks: [{ buttons: side }] }).body as { elements: unknown[] }).elements);
  return card;
}

/**
 * An ask once answered (or lapsed): what was asked, then who decided what and when and what came of it
 * (decidedBlocks). An approval's result is the tool's output for the agent: one line on the card, the
 * rest folded. No buttons.
 */
async function answeredCard(app: App, ask: Ask): Promise<Record<string, unknown>> {
  const immediate = isImmediateAsk(ask) && ask.status === "answered";
  const approval = ask.kind === "approval";
  const head = ask.ui?.head;
  const text = comparisonLink(app, ask, ask.question);
  // A host card keeps its head with the outcome as the tag; what it asked closes into a fold.
  const question: CardBlock[] = !text ? []
    : head ? [{ fold: { title: "当时的内容", markdown: await resolveCitationsSync(app, truncate(text, 3000)) } }]
    : [{ markdown: await resolveCitationsSync(app, truncate(text, approval ? 800 : 1500)) }];
  const titled = (title: string, tag: { text: string; tone: Tone }): Pick<CardSpec, "title" | "subtitle" | "tag"> =>
    head ? { title: head.title || title, ...(head.subtitle ? { subtitle: truncate(head.subtitle, 80) } : {}), tag } : ask.kind === "suggestion" ? {} : { title };
  // A host card's outcome is its tag on a plain header (a grey header would swallow a grey tag); others turn grey.
  const grey = head ? {} : { color: "grey" };
  // Someone omem does not know shows as a bare Feishu id: leave the name out then.
  // The card may sit in a group: the owner by name there.
  const name = ask.answeredBy ? await nameForOthers(app, ask.answeredBy) : null;
  const when = { by: name && !/^o[un]_/.test(name) ? name : null, at: ask.answeredAt, timeZone: app.config.timezone };
  // Lapsed without an answer (agents/ask-expiry.ts): why, and no buttons.
  const lapsedAs = ask.lapsedAs || "已失效";
  if (ask.status === "cancelled" && ask.lapsed) return buildCard({ ...grey, ...titled(`${TITLE[ask.kind]} · ${lapsedAs}`, { text: lapsedAs, tone: "neutral" }), blocks: [...question, ...decidedBlocks({ verdict: `${lapsedAs}：${ask.lapsed}`, at: ask.answeredAt, timeZone: app.config.timezone })] });
  if (ask.status === "cancelled") {
    // Closed with a note on how (the assistant passed on the owner's answer): say so, not just "lapsed".
    const d = ask.result ? { verdict: "已在别处处理", result: await resolveCitationsSync(app, ask.result), plain: true } : { verdict: "已失效（在对话或网页上接着处理了）" };
    const state = ask.result ? "已在别处处理" : "已失效";
    return buildCard({ ...grey, ...titled(`${TITLE[ask.kind]} · ${state}`, { text: state, tone: "neutral" }), blocks: [...question, ...decidedBlocks(d)] });
  }
  if (approval) {
    const d = { ...when, verdict: ask.approved ? "批准" : "拒绝", words: ask.ui?.fields?.length && ask.result ? null : ask.answer, result: ask.approved ? ask.result : null };
    const title = ask.approved ? (d.result ? (resultSummary(d.result).ok ? "已批准并执行" : "已批准，执行失败") : "已批准") : "已拒绝";
    return buildCard({ ...titled(title, { text: ask.approved ? "已批准" : "已拒绝", tone: ask.approved ? "success" : "danger" }), ...(head ? {} : { color: decidedColor(d, !!ask.approved) }), blocks: [...question, ...decidedBlocks(d)] });
  }
  if (immediate) return buildCard({ ...grey, ...titled("已处理", { text: "已处理", tone: "neutral" }), blocks: [...question, ...decidedBlocks({ ...when, verdict: ask.result ?? "已处理" })] });
  const from = await sourceBlocks(app, ask) ?? [];
  const blocks: CardBlock[] = [...from, ...question, ...decidedBlocks({ ...when, verdict: ask.value ? "已填写" : `已选：${ask.answer ?? ""}`, result: ask.result ? await resolveCitationsSync(app, ask.result) : null, plain: true })];
  if (ask.value && ask.answer) blocks.splice(question.length + from.length + 1, 0, { markdown: cardText(truncate(ask.answer, 3000)) });
  return buildCard({ ...grey, ...titled(ask.kind === "question" ? "已回答" : TITLE[ask.kind], { text: ask.value ? "已填写" : "已回答", tone: "neutral" }), blocks });
}

/** Where an ask goes in Feishu, or null when this channel is not the one to show it. */
async function targetFor(app: App, ask: Ask, ownerOpenId: string | undefined): Promise<{ target: Target; chatId: string | null; bot: string; scheduled?: boolean } | null> {
  // A command held by the command rules sends its own card to its approver (agents/command-gate.ts).
  if (ask.handler === "command-gate") return null;
  const context = (await one<{ context: string | null }>(app.db, "select context from asks where id = ?", ask.id))?.context;
  const { deliverTo, teamLineId } = JSON.parse(context ?? "{}") as { deliverTo?: ChatAddress; teamLineId?: string };
  if (deliverTo) {
    if (deliverTo.channel !== "lark" && !deliverTo.channel.startsWith("lark:")) return null;
    const bot = botOfChannel(deliverTo.channel);
    const replyTo = deliverTo.replyTo ?? (deliverTo.topicId ? (await one<{ message_id: string }>(app.db,
      "select message_id from lark_messages where chat_id = ? and thread_id = ? order by create_ms desc limit 1", deliverTo.chatId, deliverTo.topicId))?.message_id : undefined);
    return { target: { ...(deliverTo.chatId.startsWith("ou_") ? { userId: deliverTo.chatId } : { chatId: deliverTo.chatId }), bot,
      ...(replyTo ? { replyTo, inThread: !!deliverTo.topicId, conversationId: ask.conversationId } : {}) }, chatId: deliverTo.chatId, bot };
  }
  // Asked of someone else: their own private chat with the bot, never the asker's chat.
  if (ask.askedBy) {
    const openId = ask.userId === OWNER ? ownerOpenId : await larkOpenIdOf(app, ask.userId);
    return openId ? { target: { userId: openId, bot: "main" }, chatId: null, bot: "main" } : null;
  }
  // Approvals naming shared files or invitees go to the approver's private chat.
  if (ask.kind === "approval" && (ask.tool?.startsWith("lark_doc_") || ask.tool === "lark_write" || ask.tool === "lark_invite" || ask.tool === "lark_chat_create" || ask.tool === "lark_chat_manage")) {
    const openId = ask.userId === OWNER ? ownerOpenId : await larkOpenIdOf(app, ask.userId);
    return openId ? { target: { userId: openId, bot: "main" }, chatId: null, bot: "main" } : null;
  }
  if (ask.conversationId) {
    const t = await one<{ channel: string; external_id: string | null; last: string | null; topic: string | null }>(app.db, "select channel, external_id, json_extract(settings, '$.lastTopicId') topic, json_extract(settings, '$.lastMessageId') last from conversations where id = ?", ask.conversationId);
    // The host's own decisions about background work (a review plan, a finished review) reach the
    // person in Feishu even when the work was asked for elsewhere; an agent's question stays in its chat.
    const hostAsk = !!await one(app.db, "select 1 from asks where id = ? and (json_extract(context, '$.handler') is not null or json_extract(context, '$.itemStepOperation') is not null)", ask.id);
    if (t && t.channel !== "lark" && !t.channel.startsWith("lark:") && !hostAsk) return null;
    if (t?.external_id && (t.channel === "lark" || t.channel.startsWith("lark:"))) {
      // The card goes through the bot of the conversation (lark.bots), whose ids it then uses.
      const bot = botOfChannel(t.channel);
      const [chatId, topic] = t.external_id.split("#");
      return { target: (t.topic ?? topic) && t.last ? { replyTo: t.last, inThread: true, bot, chatId, conversationId: ask.conversationId } : { chatId, bot }, chatId, bot };
    }
  }
  // No Feishu conversation: the person's private chat with the bot (suggestions only live under a reply).
  if (ask.kind === "suggestion") return null;
  const openId = ask.userId === OWNER ? ownerOpenId : await larkOpenIdOf(app, ask.userId);
  // 团队线巡看已经按收件人自己的安静时段挑过发送时间。
  return openId ? { target: { userId: openId, bot: "main" }, chatId: null, bot: "main", scheduled: ask.handler === "member-progress" && !!teamLineId } : null;
}

/** A user's tenant-wide user_id (known from the main bot's id for them), for cards of the other bots. */
async function larkUserIdOf(app: App, userId: string) {
  const openId = await larkOpenIdOf(app, userId);
  return openId ? (await one<{ user_id: string | null }>(app.db, "select user_id from lark_people where bot_open_id = ?", openId))?.user_id ?? undefined : undefined;
}

/**
 * A view shown under a reply (`show`), as a card of its own after the reply. The web page is linked only
 * when it shows more than the card (an interactive page, what a card cuts or could not upload).
 */
export async function viewCard(app: App, view: { id: string; runId?: string; chatId?: string; title: string; components: Parameters<typeof viewCardBlocks>[1] }, images?: Map<string, CardImage>) {
  const { target: link } = larkUiLink(app, view.id);
  const web = /^https?:/.test(link) && !viewFullyDrawn(view.components, images);
  const page = view.components.some((c) => c.type === "page");
  const title = plainLabel(view.title);
  const summary = viewSummary(title, view.components);
  return buildCard({ ...(title ? { title } : {}), color: viewColor(view.components), ...(summary ? { summary } : {}), blocks: [...await viewCardBlocks(app, view.components, { linked: web, images, cite: { runId: view.runId, chatId: view.chatId } }), ...(web ? [{ buttons: [page ? { text: "打开交互页", url: link, style: "primary" as const } : { text: "在网页上查看", url: link }] }] : [])] });
}

/** Who may answer, in the posting bot's ids (the owner's open_id there; others by their main-bot id or user_id). */
async function answererId(app: App, ask: Ask, bot: string) {
  return ask.userId === OWNER ? larkOwnerOpenId(app, bot) : bot === "main" ? await larkOpenIdOf(app, ask.userId) : await larkUserIdOf(app, ask.userId);
}

/** In a group the card says whose turn it is; a private chat needs no @. */
const groupMention = async (app: App, chatId: string | null, who: string | null | undefined) => (chatId && !await larkPrivateChat(app, chatId) ? who ?? null : null);

/** The card's buttons answer through this interaction. */
function bindCard(card: Record<string, unknown>, id: string) {
  const bind = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    if (node.tag === "button") {
      node.name = `${node.name}__${id}`;
      for (const behavior of (node.behaviors ?? []) as { type: string; value?: Record<string, unknown> }[]) {
        if (behavior.type === "callback") behavior.value = { ...behavior.value, interactionId: id };
      }
    }
    for (const child of Object.values(node)) if (child && typeof child === "object") {
      if (Array.isArray(child)) child.forEach(bind);
      else bind(child);
    }
  };
  bind(card);
  return card;
}

/** Text as pieces of four characters, without markup, links and spacing: what two texts share. */
function grams(text: string) {
  const plain = text.replace(/\]\([^)]*\)/g, "]").replace(/[\s*_`|#>\-\[\]（）()，。、：:；;！!？?“”"'·…]+/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 4 <= plain.length; i++) out.add(plain.slice(i, i + 4));
  return out;
}

/** How much of `answer` the `question` already says (0–1): the share of its pieces found there. */
export function alreadySaid(answer: string, question: string) {
  const a = grams(answer);
  if (!a.size) return 1;
  const q = grams(question);
  let hit = 0;
  for (const g of a) if (q.has(g)) hit++;
  return hit / a.size;
}

/** An answer this short after a question card only points at it (“卡片已发给你”). */
const POINTS_ONLY = 30;
/** An answer saying this much of the question again repeats it. */
const REPEATS = 0.4;

/**
 * The turn's answer right after its own question in the same chat (ask_user, still waiting): when it
 * only points at the card or mostly says the question again, it goes into the card, folded, instead
 * of out as a second message saying the same. Returns the card's message id, or null to send it.
 */
export async function foldIntoAsk(app: App, runId: string, chatId: string, answer: string): Promise<string | null> {
  const ask = await one<{ id: string }>(app.db, "select id from asks where run_id = ? and status = 'pending' and kind in ('question','approval') order by created_at desc limit 1", runId);
  if (!ask) return null;
  const inter = await one<{ id: string; message_id: string; bot: string | null; payload: string }>(app.db,
    "select id, message_id, bot, payload from card_interactions where purpose = 'ask' and status = 'open' and message_id is not null and chat_id = ? and json_extract(payload, '$.askId') = ? order by created_at desc limit 1", chatId, ask.id);
  if (!inter) return null;
  const a = await getAsk(app, ask.id);
  const plain = answer.replace(/\s+/g, "");
  if (plain.length > POINTS_ONLY && alreadySaid(answer, a.question) < REPEATS) return null;
  const bot = inter.bot ?? "main";
  await updateLarkCard(inter.message_id, bindCard(await askCard(app, a, { mention: await groupMention(app, chatId, await answererId(app, a, bot)), note: answer }), inter.id), bot);
  await run(app.db, "update card_interactions set payload = json_set(payload, '$.note', ?) where id = ?", answer, inter.id);
  return inter.message_id;
}

export async function postEphemeralAsk(app: App, ask: Ask, chatId: string, bot: string, person: string, title?: string) {
  return postAsk(app, ask, { target: { chatId, bot }, chatId, bot }, person, title);
}

/** An action attached to a notification should use the same permission and card callback as an ask. */
export async function postNotificationAsk(app: App, askId: string, target: Target, title: string) {
  const ask = await getAsk(app, askId);
  if (ask.status !== "pending") return null;
  return postAsk(app, ask, { target, chatId: target.chatId ?? null, bot: "main" }, undefined, title);
}

/** Posted and revised questions look up the recipient in the group before choosing the action. */
async function pendingCard(app: App, ask: Ask, id: string, opts: AskRenderOptions = {}) {
  if (!ask.askedBy || ask.handler || ask.kind !== "question") return bindCard(await askCard(app, ask, opts), id);
  const { askGroupAccess } = await import("../identity/lark-ask-join.ts");
  const groupAccess = await askGroupAccess(app, ask);
  return bindCard(await askCard(app, await getAsk(app, ask.id), { ...opts, groupAccess }), id);
}

export async function handleAskJoin(app: App, interactionId: string, askId: string, by: string | null | undefined) {
  const { joinAskChat } = await import("../identity/lark-ask-join.ts");
  const { content, access } = await joinAskChat(app, askId, by);
  const ask = await getAsk(app, askId);
  const images = ask.ui?.view?.length ? await cardImages(ask.ui.view, (await getInteraction(app, interactionId))?.bot, app) : undefined;
  return { content, card: bindCard(await askCard(app, await getAsk(app, askId), { groupAccess: access, images }), interactionId) };
}

export async function postAsk(app: App, ask: Ask, to: NonNullable<Awaited<ReturnType<typeof targetFor>>> & { recipients?: string[] }, ephemeralTo?: string, title?: string) {
  // 群里的下一步不限定谁点：点的时候再核对是不是 omem 成员。
  const who = ask.steps || to.recipients ? undefined : ephemeralTo ?? await answererId(app, ask, to.bot);
  const id = await recordInteraction(app, { messageId: null, chatId: to.chatId, conversationId: ask.conversationId, runId: ask.runId, purpose: "ask", allowed: to.recipients ?? (who ? [who] : []), payload: { askId: ask.id, ...(ephemeralTo ? { ephemeral: true } : {}) }, bot: to.bot });
  const images = ask.ui?.view?.length ? await cardImages(ask.ui.view, to.bot, app) : undefined;
  try {
    let card = await pendingCard(app, ask, id, { mention: ephemeralTo || title || to.recipients ? null : await groupMention(app, to.chatId, who), title, images });
    if (to.recipients && to.chatId) card = mentionInCard(card, to.recipients);
    if (ask.handler === "mention-decide") await (await import("../hooks/rules-cards.ts")).appendMentionContinue(app, ask.runId, card);
    if (ask.runId && await larkOutputRecalled(app, ask.runId))
      throw new HttpError(409, "原任务已随飞书消息撤回");
    const sent = ephemeralTo ? await sendEphemeral(to.chatId!, ephemeralTo, card, to.bot, ask.runId)
      : await sendLark({ ...to.target, runId: ask.runId }, { card });
    await bindInteraction(app, id, sent.messageId);
    if (await recallSentOutput(app, { runId: ask.runId, chatId: to.chatId, bot: to.bot, messageId: sent.messageId, ephemeral: !!ephemeralTo }))
      throw new HttpError(409, "原任务已随飞书消息撤回");
    await markAskSent(app, ask.id);
    // A click may have completed while the send request was still returning.
    const current = await getAsk(app, ask.id);
    if (!ephemeralTo && current.status !== "pending") await updateLarkCard(sent.messageId, await askCard(app, current), to.bot).catch(() => {});
    return sent;
  } catch (error) {
    if (!(await getInteraction(app, id))?.messageId) await run(app.db, "update card_interactions set status = 'expired' where id = ?", id);
    throw error;
  }
}

const registered = new WeakMap<App, { ownerOpenId: () => string | undefined; available: () => boolean }>();
const sending = new Set<string>();

export async function releaseDeferredAsks(app: App, at = new Date()) {
  const registration = registered.get(app);
  if (!registration || !registration.available() || await inQuietHours(app, at)) return;
  const rows = await all<{ id: string }>(app.db, `select id from asks where status='pending'
    and json_extract(context,'$.deferredUntil') <= ? order by json_extract(context,'$.deferredUntil') limit 100`, at.toISOString());
  for (const { id } of rows) {
    if (registered.get(app) !== registration || !registration.available()) return;
    if (sending.has(id)) continue;
    sending.add(id);
    try {
      // Recheck after awaiting the previous card; another heartbeat or an answer can settle it.
      if (!await one(app.db, "select 1 from asks where id=? and status='pending' and json_extract(context,'$.deferredUntil') is not null", id)) continue;
      const ask = await getAsk(app, id);
      const to = await targetFor(app, ask, registration.ownerOpenId());
      if (to) await postAsk(app, ask, to);
    }
    catch (e) { console.warn("[omem] 提问卡补发失败", e); }
    finally { sending.delete(id); }
  }
}

export function larkAskParts(app: App, ownerOpenId: () => string | undefined) {
  const registration = { ownerOpenId, available: () => moduleEnabled("lark") && !!channelOf(app, "lark") };
  registered.set(app, registration);
  const view: Parameters<typeof addViewSink>[0] = async (app, view) => {
    const to = await viewTarget(app, view.conversationId);
    if (!to) return false;
    await prefetchLarkPositions(app, viewReferences(view.components), view.runId);
    const card = await viewCard(app, { ...view, chatId: to.chatId }, await cardImages(view.components, to.bot, app));
    const sent = await sendLark({ ...to, runId: view.runId }, { card });
    if (sent.messageId) await attachShareMessage(app, view.runId, sent.messageId);
    return true;
  };
  const asks = {
    async show(app, ask) {
      // A held command sends its own approval card to an approver with a Feishu id (agents/command-gate.ts):
      // shown already, so no notification card says the same again.
      if (ask.handler === "command-gate") return !!await one(app.db, "select 1 from asks where id = ? and json_extract(context, '$.lark.id') is not null", ask.id);
      const to = await targetFor(app, ask, ownerOpenId());
      if (!to) return false;
      // A deadline check can be the owner’s explicit timed reminder, not an additional nudge.
      // Next steps for a group follow the message just posted there: quiet hours are about buzzing the owner.
      const scheduled = to.scheduled || !!ask.steps || (ask.handler === "item-deadline-check" && !!await one(app.db, "select 1 from asks where id=? and json_extract(context,'$.scheduledReminder')=1", ask.id));
      const plan = await deliveryPlan(app, { outlet: "lark", urgency: await askUrgency(app, ask), scheduled });
      if (plan.when === "later") {
        await run(app.db, "update asks set context = json_set(coalesce(context,'{}'), '$.deferredUntil', ?) where id = ?", plan.at!, ask.id);
      } else {
        await postAsk(app, ask, to);
      }
      return true;
    },
    async revised(app, ask) {
      const row = await one<{ id: string; message_id: string | null }>(app.db, "select id, message_id from card_interactions where purpose = 'ask' and status = 'open' and json_extract(payload, '$.askId') = ? and json_extract(payload,'$.ephemeral') is null and message_id is not null order by created_at desc limit 1", ask.id);
      if (row?.message_id) await updateLarkCard(row.message_id, await pendingCard(app, ask, row.id), (await getInteraction(app, row.id))?.bot).catch(() => {});
    },
    async closed(app, ask) {
      if (ask.handler === "credential-confirm") {
        await run(app.db, "update card_interactions set status='done' where purpose='ask' and json_extract(payload,'$.askId')=? and json_extract(payload,'$.ephemeral')=1", ask.id);
      }
      // The card that reached Feishu: a send that failed leaves an expired row without a message.
      const row = await one<{ id: string; message_id: string | null }>(app.db, "select id, message_id from card_interactions where purpose = 'ask' and json_extract(payload, '$.askId') = ? and message_id is not null and json_extract(payload,'$.ephemeral') is null order by status = 'open' desc, created_at desc limit 1", ask.id);
      if (!row?.message_id) return;
      await closeInteraction(app, row.id, ask.answeredBy ?? "");
      await updateLarkCard(row.message_id, await askCard(app, ask), (await getInteraction(app, row.id))?.bot).catch(() => {});
    },
  } satisfies Parameters<typeof addAskSink>[0];
  return { asks, view, unregister: () => { if (registered.get(app) === registration) registered.delete(app); } };
}

/** Compatibility registration for callers that do not start a channel instance. */
export function registerLarkAsks(app: App, ownerOpenId: () => string | undefined) {
  const { asks, view } = larkAskParts(app, ownerOpenId);
  // Standalone callers keep the legacy heartbeat registration without a channel instance.
  registered.set(app, { ownerOpenId, available: () => moduleEnabled("lark") });
  addAskSink({ ...asks,
    // Compatibility callers have no instance to declare the reply's fallback delay.
    suggestionFallbackMs: (_a, channel) => channel === "lark" || channel.startsWith("lark:") ? LARK_SUGGESTION_FALLBACK_MS : undefined,
  });
  addViewSink(view);
}

/** A card form much bigger than this goes to the web page instead (Feishu caps a card at about 30 KB). */
const CARD_FORM_MAX = 24_000;
/** The longest text a card's input box takes (Feishu's `max_length`). */
const CARD_INPUT_MAX = 1000;
/** A checklist this long is easier on the web page. */
const CARD_CHECKLIST_MAX = 12;

/**
 * A question's fields as card form fields (docs/v2/kernel/interactive-ui.md, “卡片里直接画”), or null when
 * they do not fit a card. A card cannot hide a field by another's answer: a conditional field says
 * when it applies, is never marked required there, and the host drops it when it does not apply.
 */
export function cardFields(fields: UiField[]): CardField[] | null {
  const out: CardField[] = [];
  const labelOf = (id: string) => fields.find((f) => f.id === id)?.label ?? id;
  for (const f of fields) {
    const when = f.show_if ? `（${labelOf(f.show_if.field)}${f.show_if.in ? `选了 ${f.show_if.in.join(" / ")}` : f.show_if.equals !== undefined ? `是 ${f.show_if.equals === true ? "是" : f.show_if.equals === false ? "否" : f.show_if.equals}` : "填了"} 时填）` : "";
    const label = `${f.label}${when}${f.help ? `\n${f.help}` : ""}`;
    const required = f.required && !f.show_if;
    const name = `f_${f.id}`;
    // The field's heading (UiField `group`) goes on the first card field it becomes.
    const first = out.length;
    switch (f.type) {
      case "text":
      case "textarea":
        // Longer words than the box takes are changed on the web page.
        if ((f.default?.length ?? 0) > CARD_INPUT_MAX) return null;
        out.push({ type: "input", name, label, required, multiline: f.type === "textarea", ...(f.placeholder ? { placeholder: f.placeholder } : {}), ...(f.default ? { default: f.default } : {}) });
        break;
      case "number":
        out.push({ type: "input", name, label, required, placeholder: `数字${f.min !== undefined || f.max !== undefined ? `（${f.min ?? ""}–${f.max ?? ""}）` : ""}`, ...(f.default !== undefined ? { default: String(f.default) } : {}) });
        break;
      case "choice":
      case "multi":
        out.push({ type: f.type === "choice" ? "select" : "multi_select", name, label, required, options: f.options.map((o) => ({ text: o, value: o })), ...(f.type === "choice" && f.default ? { default: f.default } : {}) });
        break;
      case "scale":
        out.push({ type: "select", name, label, required, options: ["1", "2", "3", "4", "5"].map((o) => ({ text: o, value: o })) });
        break;
      case "date":
      case "datetime":
        out.push({ type: f.type, name, label, required });
        break;
      case "toggle":
        out.push({ type: "checkbox", name, label, checked: !!f.default });
        break;
      case "pick":
        out.push({ type: "select", name, label, required, options: f.items.map((i) => ({ text: i.title, value: i.id })) });
        break;
      case "rank":
      case "table":
        // Ordering and editing rows need the web page.
        return null;
      case "checklist":
        if (f.items.length > CARD_CHECKLIST_MAX) return null;
        f.items.forEach((it, i) => {
          out.push({ type: "select", name: `c_${f.id}__${it.id}`, label: `${i === 0 ? `${label}\n` : ""}${it.title}`, required, options: f.choices.map((c) => ({ text: c, value: c })) });
          if (f.note) out.push({ type: "input", name: `n_${f.id}__${it.id}`, placeholder: "备注（可不填）" });
        });
        break;
    }
    if (f.group && out[first]) out[first].group = f.group;
  }
  return out.length <= 40 ? out : null;
}

/** Feishu's date pickers answer “2026-11-15 +0800” and “2026-11-15 14:00 +0800”. */
function cardTime(v: unknown, withTime: boolean) {
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?(?:\s*([+-]\d{2}):?(\d{2}))?/.exec(v.trim()) : null;
  if (!m) return v;
  if (!withTime) return m[1];
  return `${m[1]}T${m[2] ?? "00:00"}:00${m[3] ? `${m[3]}:${m[4]}` : ""}`;
}

/** What a card form sent, as the values a question's fields take. */
export function valueFromCard(fields: UiField[], form: Record<string, unknown>) {
  const value: Record<string, unknown> = {};
  for (const f of fields) {
    const v = form[`f_${f.id}`];
    switch (f.type) {
      case "checklist": {
        const map: Record<string, { choice: string; note?: string }> = {};
        for (const it of f.items) {
          const choice = form[`c_${f.id}__${it.id}`];
          const note = form[`n_${f.id}__${it.id}`];
          if (typeof choice === "string" && choice) map[it.id] = { choice, ...(typeof note === "string" && note.trim() ? { note } : {}) };
        }
        if (Object.keys(map).length) value[f.id] = map;
        break;
      }
      case "toggle":
        if (v !== undefined) value[f.id] = v === true || v === "true";
        break;
      case "scale":
        if (v !== undefined && v !== "") value[f.id] = Number(v);
        break;
      case "date":
      case "datetime":
        if (v) value[f.id] = cardTime(v, f.type === "datetime");
        break;
      default:
        if (v !== undefined && v !== null && v !== "") value[f.id] = v;
    }
  }
  return value;
}

/** A click or form submit on an ask card (lark-actions routes purpose "ask" here). */
export async function handleAskAction(app: App, interactionId: string, askId: string, action: { name?: string; value?: unknown; formValue?: unknown }, by: string) {
  const ask = await getAsk(app, askId);
  if (ask.status !== "pending") return { toast: "已经处理过了", card: await askCard(app, ask) };
  const text = typeof action.formValue === "object" && action.formValue ? String((action.formValue as { text?: unknown }).text ?? "").trim() : "";
  const fromValue = typeof action.value === "object" && action.value ? String((action.value as { action?: unknown }).action ?? "") : "";
  const opt = /^opt_(\d+)$/.exec(action.name ?? "")?.[1] ?? /^ask:(\d+)$/.exec(fromValue)?.[1];
  let input: Parameters<typeof answerAsk>[2];
  const form = typeof action.formValue === "object" && action.formValue ? (action.formValue as Record<string, unknown>) : null;
  if (ask.kind !== "approval" && ask.ui?.fields?.length && form && Object.keys(form).some((k) => /^[fcn]_/.test(k))) {
    // A form filled in on the card: checked here first, so a mistake keeps the card open with the reason.
    const value = valueFromCard(ask.ui.fields, form);
    try {
      normalizeAnswers(ask.ui.fields, value);
    } catch (e) {
      return { toast: e instanceof HttpError ? e.message : "填写有误" };
    }
    input = { value, text, by };
  } else if (ask.kind === "approval") {
    // Non-form callbacks may carry only the value, or a generated button name.
    const named = action.name === "approve" || action.name === "reject" ? action.name : undefined;
    const value = fromValue === "approve" || fromValue === "reject" ? fromValue : undefined;
    if ((named && value && named !== value) || (!named && !value)) return { toast: "请点批准或拒绝" };
    const approved = (named ?? value) === "approve";
    input = { approved, text, by };
    if (approved && ask.ui?.fields?.length) input.value = valueFromCard(ask.ui.fields, form ?? {});
  } else if (opt !== undefined) input = { choice: Number(opt), text, by };
  else if (text) input = { text, by };
  else return { toast: "请选一个选项或写下回答" };
  await run(app.db, "update card_interactions set handled_at = datetime('now'), handled_by = ? where id = ?", by, interactionId);
  // Feishu waits about 3 s for this answer, and some answers take longer (confirming a delegation
  // pushes its branches): past ANSWER_WAIT_MS the click is acknowledged and the work goes on; the card
  // is updated again when the ask closes.
  const inter = ask.steps && await getInteraction(app, interactionId);
  const answering = dbTurn(() => answerAsk(app, askId, { ...input, ...(inter && { at: { chatId: inter.chatId, messageId: inter.messageId } }), deferEffects: !!ask.handler || ask.kind === "approval" }));
  const done = await Promise.race([answering, new Promise<null>((ok) => setTimeout(() => ok(null), ANSWER_WAIT_MS))]);
  if (!done) {
    answering.catch((e) => console.warn(`[omem] 卡片回答 ${askId} 处理失败：${(e as Error).message}`));
    return { toast: "收到，正在处理，完成后卡片会更新", card: await askCard(app, await getAsk(app, askId)) };
  }
  if (done.handler === "queries-once") return { toast: done.approved ? "已批准本次查询" : "已拒绝本次查询", card: await askCard(app, done) };
  if (isImmediateAsk(done)) return { toast: done.result ?? "已处理", card: await askCard(app, done) };
  if (ask.handler || ask.kind === "approval") return { toast: "收到，正在处理，完成后卡片会更新", card: await askCard(app, done) };
  return { toast: ask.steps ? "收到，按你的权限去做，结果回在群里" : ask.kind === "suggestion" ? "收到，接着做" : "已回答", card: await askCard(app, done) };
}
