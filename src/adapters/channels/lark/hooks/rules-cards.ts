import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { registerProbeProposalChannel, decideProposal, type Proposal } from "../../../../loops/rules/probes/probes.ts";
import { registerRuleScriptChannel, scriptTrigger, decideScript, type ScriptInput, type ScriptDecision } from "../../../../loops/rules/script.ts";
import { canContinue, continueFromCard, decideCard, registerFirstLookChannel, DIRECTION_FIELD } from "../../../../kernel/agent/first-look/first-look.ts";
import { OWNER } from "../../../../core/users.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { scriptCard, proposalCard, firstLookCard, firstLookQuote, privateSuggestion, continueForm } from "../cards/renderers/rules-cards.ts";
import { resolveMention } from "../identity/lark-people.ts";
import { buildCard, larkOwnerOpenId, recordInteraction, sendLark, sendEphemeral, getInteraction, updateLarkCard, closeInteraction } from "../messages/lark-send.ts";
import { ownerInChatKnown } from "../bot/lark-guest.ts";

export { decideScript, decideProposal, decideCard, continueFromCard };
export type { ScriptInput, ScriptDecision, Proposal };
export { DIRECTION_FIELD };
export const MENTION_CONTINUE = "mention_continue";

/** The reminder keeps its own links, draft or decision. Only the extra form asks for a deeper look. */
export async function appendMentionContinue(app: App, runId: string | null | undefined, card: Record<string, unknown>) {
  if (!runId || !await canContinue(app, { source: "mention" })) return;
  const row = await one<{ input: string }>(app.db, "select input from runs where id = ? and kind = 'first-look'", runId);
  if (!row || JSON.parse(row.input).source !== "mention") return;
  const owner = larkOwnerOpenId(app, "main");
  if (!owner) return;
  const form = buildCard({ blocks: [continueForm(DIRECTION_FIELD, false, MENTION_CONTINUE)] });
  (card.body as { elements: unknown[] }).elements.push(...(form.body as { elements: unknown[] }).elements);
  return owner;
}
export type { CardBody, Buttons, CardDecision, LookMessage } from "../../../../kernel/agent/first-look/first-look.ts";

registerFirstLookChannel("lark", {
  async userId(app, userId, bot) {
    return (userId === OWNER ? larkOwnerOpenId(app, bot) : bot === "main" ? await larkOpenIdOf(app, userId) : undefined) ?? null;
  },
  ownerInChat: (app, chatId) => ownerInChatKnown(app, chatId).catch(() => null),
  quote: firstLookQuote,
  privateSuggestion,
  spec: (body, buttons, note) => firstLookCard(body, buttons, DIRECTION_FIELD, note),
  async send(app, target, content, interaction) {
    const message = "text" in content ? { markdown: content.text } : { card: buildCard(firstLookCard(content.body, content.buttons, DIRECTION_FIELD, content.note) as never) };
    const res = target.kind === "ephemeral"
      ? await sendEphemeral(target.chatId, target.userId, (message as { card: Record<string, unknown> }).card, target.bot)
      : await sendLark(target.kind === "reply"
        ? { replyTo: target.replyTo, inThread: true, bot: target.bot, runId: target.runId, purpose: "answer" }
        : target.chatId ? { chatId: target.chatId, bot: target.bot, runId: target.runId, purpose: "card" }
          : { userId: target.userId!, bot: target.bot, runId: target.runId, purpose: "card" }, message);
    const interactionId = interaction ? await recordInteraction(app, { messageId: res.messageId, ...interaction, purpose: "first-look" }) : null;
    return { messageId: res.messageId, interactionId };
  },
  reply: (_app, target, text) => sendLark({ ...target, inThread: true, purpose: "answer" }, { markdown: text }),
  interaction: async (app, id) => await getInteraction(app, id) as Awaited<ReturnType<import("../../../../kernel/agent/first-look/first-look.ts").FirstLookChannel["interaction"]>>,
  async edit(messageId, body, buttons, note, bot) {
    await updateLarkCard(messageId, buildCard(firstLookCard(body, buttons, DIRECTION_FIELD, note) as never), bot);
  },
  close: closeInteraction,
});

registerRuleScriptChannel("lark", {
  owner(app, why) {
    const id = larkOwnerOpenId(app, "main");
    if (!id) throw new HttpError(400, "主机器人还不知道你是谁，没法发审批卡片");
    return { id, idType: "open_id", name: "本人", why };
  },
  async person(app, who, why) {
    const p = await resolveMention(app, who);
    if ("all" in p) return null;
    const id = p.userId;
    return { id, idType: id.startsWith("ou_") ? "open_id" : "user_id", name: p.name || who, why };
  },
  async send(app, runId, input, approver) {
    const card = buildCard(scriptCard(input, scriptTrigger(input)) as never);
    const sent = await sendLark({ userId: approver.id, userIdType: approver.idType, bot: "main" }, { card });
    await recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: null, runId,
      purpose: "rule-script", allowed: [approver.id], payload: { runId }, bot: "main" });
  },
});

async function probeTarget(app: App) {
  const owner = larkOwnerOpenId(app, "main");
  const dm = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'"))?.value;
  if (!dm && !owner) throw new HttpError(400, "主机器人还不知道你是谁，没法发只给你看的卡片");
  return { owner, dm };
}
registerProbeProposalChannel("lark", {
  async send(app, from, proposal) {
    const { owner, dm } = await probeTarget(app);
    const card = buildCard(proposalCard(proposal) as never);
    const sent = await sendLark(dm ? { chatId: dm, bot: "main", runId: from.runId, purpose: "card" } : { userId: owner!, bot: "main", runId: from.runId, purpose: "card" }, { card });
    await recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: from.conversationId ?? null, runId: from.runId,
      purpose: "probe-proposal", allowed: owner ? [owner] : [], payload: { proposal, at: new Date().toISOString() }, bot: "main" });
    return { inGroup: false };
  },
});
