import { seqFilter, seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { now, zonedParts } from "../../../../core/util.ts";
import { channelOf, sendTo } from "../../../../kernel/channels/registry.ts";
import { selfAssist } from "../../../../kernel/identity/member-assist.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import { askable, askedSoFar, lookBack, repeated } from "../../members/reminder-budget.ts";
import { groupText, sayInGroup, talkingHours } from "../../members/ask-people.ts";
import { waitsOf } from "../plan/store.ts";
import { CHANNEL } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { keptFacts } from "../signals/facts.ts";
import { getPost, postsOfDay, setPost, todayIn, type Post, type PostItem } from "./posts.ts";

/**
 * 真正往群里发（docs/v2/loops/team-tracking.md 5.3–5.5）。只有这里会发：看过点了发的，和点过“以后直接发”的。只用机器人发。
 * 该不该发在这时再看一遍：确认的时候可能已经过了时间、群里说够了、他刚说过进展。
 */
/** 一个需求群一天几条主动消息，推送群一天几条变化。 */
const PER_NEED_GROUP = 2, PER_REPORT_CHAT = 3;
/** 今天这个群还能不能再说一条这种的。`pending` 为真时，等着人看的也占一条：不让人看一堆注定发不出去的。 */
export async function roomIn(app: App, p: Pick<Post, "kind" | "chatId">, day: string, pending: boolean, except?: string) {
  const states = pending ? ["held", "waiting", "sending", "sent"] : ["sending", "sent"];
  const said = (await postsOfDay(app, p.chatId, day)).filter(x => x.id !== except && states.includes(x.state));
  if (p.kind === "nudge") return said.filter(x => x.kind === "nudge" || x.kind === "hello").length < PER_NEED_GROUP;
  return p.kind !== "change" || said.filter(x => x.kind === "change").length < PER_REPORT_CHAT;
}

/** 现在不能发的原因。 */
async function stopped(app: App, p: Post, at: Date) {
  const { push, report } = await trackingOf(app, p.spaceId);
  if (!await talkingHours(app, at)) return "现在不是工作日的 10 点到 19 点";
  if (p.kind !== "hello" && !push[p.kind].on) return "这种推送已经关掉了";
  if ((p.kind === "status" || p.kind === "change") && report.chatId !== p.chatId) return "推送的群换过了";
  // 整体状态说到的是拟的时候列进去的每一件；“上游刚完成”里写着上游的名字。
  const upstream = (await waitsOf(app, p.items.flatMap(i => (i.key.startsWith("upstream:") ? i.itemId : [])))).map(l => l.waitsFor);
  if ((await privatelyHeld(app, "item", [...p.items.map(i => i.itemId), ...upstream, ...Object.keys(p.snapshot.columns ?? {})])).size) return "里面有一件改成了仅私下";
  if (!await roomIn(app, p, todayIn(app, at), false, p.id)) return p.kind === "change" ? `这个群今天已经发过 ${PER_REPORT_CHAT} 条变化` : `这个群今天已经说过 ${PER_NEED_GROUP} 条了`;
  return null;
}
/** A draft can outlive its recipient, risk or original chat. Recheck the same candidate without composing a new message. */
async function stillAssigned(app: App, p: Post, at: Date, items: (PostItem & { last: string })[]) {
  const risks = items.some(i => !i.runId) ? (await (await import("./nudge.ts")).wantedIn(app, p.spaceId, at)).due : [];
  const { lineAskOn, sharedLine } = await import("../../members/people.ts");
  const { teamLineProgressItems } = await import("../../members/line-overview.ts");
  return seqFilter(items, async i => {
    if (!i.runId) return risks.some(r => r.itemId === i.itemId && r.userId === i.userId && r.key === i.key && r.chats.includes(p.chatId));
    if (!i.lineId || app.config.work.teamLines.ask === "off" || !await lineAskOn(app, i.lineId)) return false;
    const line = await sharedLine(app, i.lineId);
    if (!line || line.spaceId !== p.spaceId) return false;
    return (await teamLineProgressItems(app, line, at.getTime(), app.config.work.teamLines.stallDays))
      .some(r => r.id === i.itemId && r.ownerId === i.userId && r.chatId === p.chatId && r.lastProgressAt === i.key);
  });
}

/** 推进：还该问的是哪几件，或者不能问的原因。 */
async function stillAsk(app: App, p: Post, at: Date): Promise<PostItem[] | string> {
  const userId = p.items[0].userId!, day = todayIn(app, at), { perPersonDay } = app.config.work.teamLines;
  if (!await askable(app, userId)) return "他现在不能用 omem";
  if ((await selfAssist(app, userId)).groupAsk === false) return "他不想在群里被 @";
  const open = await seqFlatMap(p.items, async i => {
    const last = (await keptFacts(app, p.spaceId, at, i.itemId)).get(i.itemId)?.lastProgressAt;
    return last ? [{ ...i, last }] : [];
  });
  if (!open.length) return "这件事已经结束了";
  const quiet = open.filter(i => i.last < p.createdAt || zonedParts(i.last, app.config.timezone).date !== day);
  if (!quiet.length) return "刚说过进展，不用再问";
  const history = await askedSoFar(app, at.getTime(), lookBack(app, at.getTime(), quiet.map(i => i.last)), false, userId);
  const due = await stillAssigned(app, p, at, quiet.filter(i => !repeated(history, { ...i, userId, lastProgressAt: i.last })));
  if (!due.length || p.edited && due.length !== p.items.length) return "已有答复或原来的事项、风险、负责人和群有变，请重新核对原文";
  const left = perPersonDay - (history.counts.get(userId) ?? 0);
  if (left <= 0 || p.edited && due.length > left) return `今天已经问过他 ${perPersonDay - left} 件了`;
  return due.slice(0, left).map(({ last, ...i }) => ({ ...i, lastProgressAt: last }));
}

/** 发一条，返回写在卡上的结果。`text` 是改过的原文；`by` 是谁点的，直接发的是当初点“直接发”的人。 */
export async function sendPost(app: App, id: string, by: string, at: Date, text?: string): Promise<string> {
  const before = (await getPost(app, id))!, edited = text !== undefined && text !== before.text;
  if (!await setPost(app, id, { state: "sending", decidedBy: by, decidedAt: now(), ...(edited ? { text, edited } : {}) }, ["held", "waiting"])) return "已经处理过了";
  const p = (await getPost(app, id))!;
  const stop = async (why: string) => { await setPost(app, id, { state: "failed", reason: why }); return `没发：${why}`; };
  try {
    const why = await stopped(app, p, at);
    if (why) return await stop(why);
    let items = p.items, sent;
    if (p.kind === "nudge") {
      const userId = p.items[0]?.userId;
      if (!userId || p.items.some(i => i.userId !== userId)) return await stop("请核对收件人");
      const mention = await channelOf(app, CHANNEL)?.groupMention?.(p.chatId, userId);
      if (!mention) return await stop("机器人或者他不在群里了");
      const ask = await stillAsk(app, p, at);
      if (typeof ask === "string") return await stop(ask);
      items = ask;
      const said = p.edited ? p.text : groupText(ask.map(i => ({ question: i.text })));
      if (said !== p.text) await setPost(app, id, { text: said, items });
      sent = await sayInGroup(app, { chatId: p.chatId, mention }, said,
        ask.map(i => ({ itemId: i.itemId, userId, question: p.edited ? p.text : i.text, title: i.title!, lineId: i.lineId ?? null, spaceId: p.spaceId, key: i.key, lastProgressAt: i.lastProgressAt ?? p.createdAt })), { runId: ask[0].runId ?? null, post: id, at });
    } else sent = await sendTo(app, { channel: CHANNEL, chatId: p.chatId, kind: "group" }, p.text, { plain: p.kind === "hello", dedupeKey: id });
    if (!sent) return await stop("飞书没有连上");
    await setPost(app, id, { state: "sent", messageId: sent.messageId, sentAt: now() });
    await audit(app, by, "tracking.post", p.chatId, { post: id, space: p.spaceId, kind: p.kind, items: items.map(i => i.itemId), direct: !p.askId, edited: p.edited });
    await app.emit({ type: "changed", entity: "space", id: p.spaceId });
    return "发出去了";
  } catch (e) { return stop((e as Error).message); }
}
