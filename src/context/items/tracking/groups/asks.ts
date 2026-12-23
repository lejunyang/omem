import type { App } from "../../../../core/app.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, webLink } from "../../../../core/util.ts";
import { createAsk, registerAskHandler, setAskResult, type Ask } from "../../../../kernel/asks/asks.ts";
import { botInvitesOf } from "../../../../kernel/channels/bot-invites.ts";
import { sendTo } from "../../../../kernel/channels/registry.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { CHANNEL, seesGroup } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import type { Found } from "./find.ts";
import { today } from "./state.ts";

/** 进群要问人的三件事：请负责人拉、有外部人员先问本人、进群后的那句话发不发。 */
export const PULL_ASK = "tracking-pull", EXTERNAL_ASK = "tracking-external", HELLO_ASK = "tracking-hello";

export const titlesOf = (g: Found) => `《${g.items[0].title}》${g.items.length > 1 ? `等 ${g.items.length} 件需求` : ""}`;
const itemLink = (app: App, g: Found) => ({ text: "看这件需求", url: webLink(app, `#/${g.items[0].kind === "line" ? "work" : "items"}/${encodeURIComponent(g.items[0].id)}`) });
const spaceName = (app: App, g: Found) => findSpace(app, g.space)?.name ?? g.space;
const guard = (_app: App, ask: Ask, _ctx: unknown, by: string) => { if (by !== ask.userId) throw new HttpError(403, "只有被问的人能回答"); };

/** 请负责人用自己的身份拉。群名只在单子上写着，或者他看得到这个群时才写。 */
export async function askToPull(app: App, g: Found, userId: string, fromTicket: boolean): Promise<Ask> {
  const port = botInvitesOf(CHANNEL)!, name = fromTicket || seesGroup(app, g.space, userId)(g.id) ? g.name : null;
  const authorized = await port.mayInvite(app, userId);
  return createAsk(app, {
    runId: null, conversationId: null, userId, allowText: false, options: [{ label: "拉进来" }, { label: "不用" }],
    question: `把 omem 的机器人拉进${name ? `「${name}」` : `${titlesOf(g)}的群`}？\n\n这是${titlesOf(g)}的需求群。点“拉进来”，就用你自己的飞书身份把机器人拉进去，只拉它一个；之后群里的消息归到「${spaceName(app, g)}」。点“不用”，这个群不再问你。`
      + (authorized ? "" : "\n\n你还没有授权“拉人进群”：先点下面的链接授权，再回来点“拉进来”。"),
    ui: { head: { title: "把机器人拉进需求群", subtitle: g.items[0].title }, links: [...(authorized ? [] : [{ text: "授权“拉人进群”", url: await port.authorizeLink(app) }]), itemLink(app, g)] },
    context: { handler: PULL_ASK, chat: g.id, space: g.space },
  });
}
registerAskHandler(PULL_ASK, async (app, ask, ctx) => {
  const { answerPull } = await import("./join.ts");
  setAskResult(app, ask.id, await answerPull(app, String(ctx.chat), ask.userId, ask.choice === 0));
}, guard, undefined, undefined, async (app, _ask, ctx, by, answer) => {
  if (answer.choice !== 0) return;
  const { enabled, perDay } = trackingOf(app, String(ctx.space)).join;
  if (!enabled) throw new HttpError(409, "这个空间已经关掉了自动进群");
  if (today(app, String(ctx.space)).joined >= perDay) throw new HttpError(409, `今天已经进了 ${perDay} 个群，到上限了，明天再点`);
  if (!await botInvitesOf(CHANNEL)?.mayInvite(app, by)) throw new HttpError(403, "先授权“拉人进群”，再点一次");
});

export const askAboutExternal = (app: App, g: Found) => createAsk(app, {
  runId: null, conversationId: null, userId: hostAccount(app).userId, allowText: false, options: [{ label: "让它进去" }, { label: "不用" }],
  question: `「${g.name ?? "一个需求群"}」里有外部人员，要让机器人进去吗？\n\n这是「${spaceName(app, g)}」里${titlesOf(g)}的需求群。进去以后，群里的消息归到这个空间。点“不用”，之后不再自动进这个群。`,
  ui: { head: { title: "有外部人员的需求群", subtitle: g.items[0].title }, links: [itemLink(app, g)] },
  context: { handler: EXTERNAL_ASK, chat: g.id },
});
registerAskHandler(EXTERNAL_ASK, async (app, ask, ctx) => {
  const { answerExternal } = await import("./join.ts");
  setAskResult(app, ask.id, await answerExternal(app, String(ctx.chat), ask.choice === 0));
}, guard);

/** 进群后说的一句，先给本人看。推送的发送确认做好以后，换成那一处。 */
export function draftHello(app: App, g: Found, by: string | null) {
  const text = `我是为${titlesOf(g)}来的${by ? `，${nameForOthers(app, by)}让我来的` : ""}；不需要的话把我移出去就行，我不会再自己进来。`;
  createAsk(app, {
    runId: null, conversationId: null, userId: hostAccount(app).userId, allowText: false, options: [{ label: "发" }, { label: "不发" }],
    question: `机器人进了「${g.name ?? "一个需求群"}」，在群里说这句吗？\n\n${text}`,
    ui: { head: { title: "机器人进了需求群", subtitle: g.name ?? g.items[0].title } },
    context: { handler: HELLO_ASK, chat: g.id, text },
  });
}
registerAskHandler(HELLO_ASK, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  const sent = await sendTo(app, { channel: CHANNEL, chatId: String(ctx.chat), kind: "group" }, String(ctx.text), { plain: true, dedupeKey: ask.id }).catch((e: Error) => e);
  setAskResult(app, ask.id, sent instanceof Error ? `没发出去：${sent.message}` : sent ? "发到群里了" : "没发出去：飞书没有连上");
}, guard);
