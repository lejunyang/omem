import { createHash } from "node:crypto";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import type { ChatAddress } from "../../kernel/channels/contract.ts";
import { deliverTo } from "../../kernel/channels/registry.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { RULE_CHANNEL, ruleIdentity } from "./actions.ts";
import { ruleAction, type RuleChannelIdentity, type RuleForwardTarget } from "./channel-points.ts";
import type { Rule, RuleAction, RuleEvent } from "./types.ts";

type ForwardAction = Extract<RuleAction, { type: "forward" }>;

const stamp = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

/**
 * What is posted: where it came from, who sent it, the owner's note, then the message itself — the one
 * a wait step got (`awaited`) when there is one, else the triggering message.
 */
export function forwardText(e: RuleEvent, note: string) {
  if (e.awaited) return [`**转发自「${e.awaited.chatName}」**（${e.awaited.sender}，${stamp(e.awaited.at)}）`, note.trim(), e.awaited.text.trim()].filter(Boolean).join("\n\n");
  const m = e.message!;
  const from = e.chat ? `${e.chat.kind === "p2p" ? "私聊" : "群"}「${e.chat.name}」` : "飞书";
  return [`**转发自${from}**（${e.sender?.name ?? "?"}，${stamp(e.at)}）`, note.trim(), m.text.trim() || `（${m.type} 消息）`].filter(Boolean).join("\n\n");
}

/** Where a forward goes, found or made by the channel (as the rule's account): the text and the sending stay here. */
async function forwardTarget(app: App, identity: RuleChannelIdentity, label: string, to: RuleForwardTarget, person?: { id: string; name: string }) {
  const handler = ruleAction(RULE_CHANNEL, "forward");
  if (!handler) throw new HttpError(400, "没有配置飞书机器人（lark.appId），没法转发");
  return handler.execute(app, identity, label, to, person);
}

/**
 * The same lookup for 有人找你 (mentions/mention-reply.ts), which replies only for this installation's
 * account; it goes once that flow passes its own identity (B10).
 */
export async function targetChat(app: App, label: string, to: RuleForwardTarget, person?: { id: string; name: string }) {
  const { userId } = await hostAccount(app);
  return forwardTarget(app, { userId, loginUserId: userId, decisionUserId: userId }, label, to, person);
}

/** `got`: what earlier probe and script steps printed (fenced), posted under the message. */
export async function forwardAction(app: App, rule: Rule, a: ForwardAction, e: RuleEvent, got = "") {
  const text = () => forwardText(e, a.note) + (got ? `\n\n**前面的步骤拿到的**\n${got}` : "");
  if (!e.message) throw new HttpError(400, "这次触发没有消息可转发");
  const identity = await ruleIdentity(app, rule);
  // The same message forwarded twice (a retry, a second capture) is posted once.
  const what = e.awaited?.id ?? e.message.id;
  const uuidFor = (chatId: string) => createHash("sha256").update(`${rule.id}:${what}:${chatId}`).digest("hex").slice(0, 32);
  // As the bot the rule fired as (the caller's), without switching bots; not connected throws.
  const post = (to: ChatAddress, dedupeKey: string) => deliverTo(app, to, text(), { dedupeKey, asCaller: true });
  if (a.to.kind === "origin") {
    // Back to whoever asked: under their message in a group, or a group with them for a private chat.
    if (!e.awaited) throw new HttpError(400, "“回到触发的会话”要放在“等某个会话的新消息”后面：转回去的是等到的那条");
    if (!e.chat) throw new HttpError(400, "这次触发没有会话");
    if (e.chat.kind === "group") {
      const { note } = await forwardTarget(app, identity, rule.name, { chatId: e.chat.id, name: e.chat.name, kind: "group" });
      await post({ channel: RULE_CHANNEL, chatId: e.chat.id, kind: "group", replyTo: e.message.id, underMessage: { inThread: !!e.message.topicId } }, uuidFor(e.chat.id));
      return { action: "forward", ok: true, detail: `已回复在「${e.chat.name}」的这条消息下${note}` };
    }
    if (e.sender?.kind !== "user" || !e.sender.id) throw new HttpError(400, "私聊的对方不是人（或不知道是谁），没法拉群");
    const { chatId, note } = await forwardTarget(app, identity, rule.name, { chatId: e.chat.id, name: e.chat.name, kind: "p2p" }, { id: e.sender.id, name: e.sender.name });
    await post({ channel: RULE_CHANNEL, chatId, kind: "group" }, uuidFor(chatId));
    return { action: "forward", ok: true, detail: `已发到和 ${e.sender.name} 的群${note}` };
  }
  if (e.chat?.id === a.to.chatId && !e.awaited) return { action: "forward", ok: true, detail: "目标就是消息所在的会话，没有转发" };
  const { chatId, note } = await forwardTarget(app, identity, rule.name, a.to as RuleForwardTarget);
  await post({ channel: RULE_CHANNEL, chatId, kind: "group" }, uuidFor(chatId));
  return { action: "forward", ok: true, detail: `已转发到「${a.to.name || a.to.chatId}」${note}` };
}
