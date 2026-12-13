import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { markAskSent, type Ask } from "../../../../kernel/asks/asks.ts";
import { onModuleSync } from "../../../../kernel/modules/sync.ts";
import { registerRuleScriptChannel, scriptAskInput, type ScriptInput } from "../../../../loops/rules/script.ts";
import { larkUser } from "../bot/lark-bots.ts";
import { registerLegacyCard, type LegacyCard } from "../cards/legacy-cards.ts";
import { scriptAskCard, scriptCard } from "../cards/renderers/rules-cards.ts";
import { resolveMention } from "../identity/lark-people.ts";
import { buildCard, closeInteraction, larkOwnerOpenId, recordInteraction, sendLark, updateLarkCard } from "../messages/lark-send.ts";

/** The old card's own ids are authoritative; never replace an unknown approver with an administrator. */
registerRuleScriptChannel("lark", {
  owner(app, why) {
    const id = larkOwnerOpenId(app, "main");
    if (!id) throw new HttpError(400, "主机器人还不知道你是谁，没法发审批卡片");
    return { id, idType: "open_id", name: "本人", why, userId: larkUser(app, { open_id: id }, "main") ?? undefined };
  },
  async person(app, who, why) {
    const p = await resolveMention(app, who);
    if ("all" in p) return null;
    const id = p.userId;
    return { id, idType: id.startsWith("ou_") ? "open_id" : "user_id", name: p.name || who, why,
      userId: larkUser(app, { open_id: id }, "main") ?? undefined };
  },
  async send(app, runId, input, approver, ask) {
    const card = ask ? scriptAskCard(app, ask) : buildCard(scriptCard(input) as never);
    const sent = await sendLark({ userId: approver.id, userIdType: approver.idType, bot: "main" }, { card });
    recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: null, runId,
      purpose: ask ? "ask" : "rule-script", allowed: [approver.id], payload: ask ? { askId: ask.id, legacyPurpose: "rule-script" } : { runId }, bot: "main" });
    if (ask) markAskSent(app, ask.id);
  },
  closed: closeRulesAsk,
});

export async function closeRulesAsk(app: App, ask: Ask) {
  const row = one<{ id: string; message_id: string; bot: string }>(app.db,
    "select id,message_id,bot from card_interactions where purpose = 'ask' and json_extract(payload, '$.askId') = ? and message_id is not null order by created_at desc limit 1", ask.id);
  if (!row) return;
  closeInteraction(app, row.id, ask.answeredBy!);
  await updateLarkCard(row.message_id, scriptAskCard(app, ask), row.bot).catch(() => {});
}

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

let undo: (() => void) | undefined;
onModuleSync(enabled => {
  undo?.(); undo = undefined;
  if (enabled.some(m => m.id === "lark")) undo = registerLegacyCard(scriptLegacyCard);
});
