import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { registerProbeProposalChannel, proposalAskInput, proposalSchema, decideProposal, type Proposal, type ProposalDecision } from "../../../../loops/rules/probes/probes.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { markAskSent, type Ask } from "../../../../kernel/asks/asks.ts";
import { onModuleSync } from "../../../../kernel/modules/sync.ts";
import { registerRuleScriptChannel, scriptAskInput, scriptTrigger, decideScript, type ScriptInput, type ScriptDecision } from "../../../../loops/rules/script.ts";
import { decideCard } from "../../../../loops/rules/listen/first-look.ts";
import { larkUser } from "../bot/lark-bots.ts";
import { registerLegacyCard, type LegacyCard } from "../cards/legacy-cards.ts";
import { scriptAskCard, scriptCard, proposalAskCard, proposalCard } from "../cards/renderers/rules-cards.ts";
import { resolveMention } from "../identity/lark-people.ts";
import { buildCard, closeInteraction, getInteraction, larkOwnerOpenId, recordInteraction, sendLark, updateLarkCard } from "../messages/lark-send.ts";

export { decideScript, decideProposal, decideCard };
export type { ScriptInput, ScriptDecision, Proposal, ProposalDecision };

/** The old card's own ids are authoritative; never replace an unknown approver with an administrator. */
registerRuleScriptChannel("lark", {
  owner(app, why) {
    const id = larkOwnerOpenId(app, "main");
    if (!id) throw new HttpError(400, "主机器人还不知道你是谁，没法发审批卡片");
    return { id, idType: "open_id", name: "本人", why, deliverTo: { channel: "lark", chatId: id, kind: "p2p" }, userId: larkUser(app, { open_id: id }, "main") ?? undefined };
  },
  async person(app, who, why) {
    const p = await resolveMention(app, who);
    if ("all" in p) return null;
    const id = p.userId;
    return { id, idType: id.startsWith("ou_") ? "open_id" : "user_id", name: p.name || who, why, deliverTo: { channel: "lark", chatId: id, kind: "p2p" },
      userId: larkUser(app, { open_id: id }, "main") ?? undefined };
  },
  async send(app, runId, input, approver, ask) {
    const card = ask ? scriptAskCard(app, ask) : buildCard(scriptCard(input, scriptTrigger(input)) as never);
    const sent = await sendLark({ userId: approver.id, userIdType: approver.idType, bot: "main" }, { card });
    const id = recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: null, runId,
      purpose: ask ? "ask" : "rule-script", allowed: [approver.id], payload: ask ? { askId: ask.id, rulesCard: "rule-script" } : { runId }, bot: "main" });
    if (ask) { rememberRulesAsk(app, ask, { cardId: id }); markAskSent(app, ask.id); }
  },
  decided: (app, ask, scriptDecision) => rememberRulesAsk(app, ask, { scriptDecision }),
  closed: closeRulesAsk,
});

export function rememberRulesAsk(app: App, ask: Ask, receipt: Record<string, unknown>) {
  const row = one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id)!;
  run(app.db, "update asks set context = ? where id = ?", JSON.stringify({ ...JSON.parse(row.context), ...receipt }), ask.id);
}

export async function closeRulesAsk(app: App, ask: Ask) {
  const context = JSON.parse(one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id)!.context);
  const id = context.cardId ?? context.legacyCard;
  if (!id) return; // Questions never sent have no channel message to close.
  const inter = getInteraction(app, id);
  if (!inter?.messageId) return;
  closeInteraction(app, inter.id, ask.answeredBy!);
  await updateLarkCard(inter.messageId, ask.handler === "rule-script" ? scriptAskCard(app, ask) : proposalAskCard(app, ask), inter.bot).catch(() => {});
}

function probeTarget(app: App) {
  const owner = larkOwnerOpenId(app, "main");
  const dm = one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'")?.value;
  if (!dm && !owner) throw new HttpError(400, "主机器人还不知道你是谁，没法发只给你看的卡片");
  return { owner, dm };
}
registerProbeProposalChannel("lark", {
  target(app) {
    const { owner, dm } = probeTarget(app);
    return { userId: owner ? larkUser(app, { open_id: owner }, "main") ?? undefined : undefined,
      deliverTo: { channel: "lark", chatId: dm ?? owner!, kind: "p2p" } };
  },
  async send(app, from, proposal, ask) {
    const { owner, dm } = probeTarget(app);
    const card = ask ? proposalAskCard(app, ask) : buildCard(proposalCard(proposal) as never);
    const sent = await sendLark(dm ? { chatId: dm, bot: "main", runId: from.runId, purpose: "card" } : { userId: owner!, bot: "main", runId: from.runId, purpose: "card" }, { card });
    // Standalone callers of registerLarkAsks keep their old purpose lookup; the callback still answers the question.
    const purpose = ask && channelOf(app, "lark") ? "ask" : "probe-proposal";
    const id = recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: from.conversationId ?? null, runId: from.runId,
      purpose, allowed: owner ? [owner] : [], payload: { proposal, at: new Date().toISOString(), ...(ask ? { askId: ask.id, rulesCard: "probe-proposal" } : {}) }, bot: "main" });
    if (ask) { rememberRulesAsk(app, ask, { cardId: id }); markAskSent(app, ask.id); }
    return { inGroup: false };
  },
  decided: (app, ask, proposalDecision) => rememberRulesAsk(app, ask, { proposalDecision }),
  closed: closeRulesAsk,
});

export const probeLegacyCard: LegacyCard = {
  purpose: "probe-proposal",
  convert(app, row) {
    if (row.allowedUsers?.length !== 1 || row.allowedUsers[0] !== hostAccount(app).userId) return null;
    if (typeof row.payload.askId === "string") return { existing: row.payload.askId };
    const parsed = proposalSchema.safeParse(row.payload.proposal);
    if (!parsed.success) return null;
    const recipient = getInteraction(app, row.id)!.allowed[0];
    return { create: proposalAskInput(parsed.data, { runId: row.runId, conversationId: row.conversationId }, row.allowedUsers[0],
      { channel: row.bot && row.bot !== "main" ? `lark:${row.bot}` : "lark", chatId: row.chatId ?? recipient, kind: row.chatId ? "group" : "p2p" }) };
  },
  click(_row, action) {
    return { name: (action.value as { action?: string } | undefined)?.action === "save" ? "opt_0" : "opt_1" };
  },
};

export const scriptLegacyCard: LegacyCard = {
  purpose: "rule-script",
  convert(app, row) {
    if (row.allowedUsers?.length !== 1 || typeof row.payload.runId !== "string") return null;
    if (!one(app.db, "select id from runs where id = ?", row.payload.runId)) return null;
    const r = getRun(app, row.payload.runId);
    const input = r.input as unknown as ScriptInput;
    if (r.kind !== "rule-script" || !input.approval || !input.event || typeof input.code !== "string" || !input.ruleName || !input.runtime) return null;
    return { create: scriptAskInput(app, r.id, row.allowedUsers[0]) };
  },
  click(_row, action) {
    return { name: (action.value as { action?: string } | undefined)?.action === "approve" ? "approve" : "reject" };
  },
};

/** Repeated steering and sharing cannot become a one-answer question without changing the card. */
export const firstLookLegacyCard: LegacyCard = { purpose: "first-look", convert: () => null, click: (_row, action) => action };

const undo: (() => void)[] = [];
onModuleSync(enabled => {
  for (const remove of undo.splice(0)) remove();
  if (enabled.some(m => m.id === "lark")) undo.push(registerLegacyCard(scriptLegacyCard), registerLegacyCard(probeLegacyCard), registerLegacyCard(firstLookLegacyCard));
});
