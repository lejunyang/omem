import { one } from "../../../../core/db.ts";
import { OWNER, larkOpenIdOf } from "../../../../core/users.ts";
import { HttpError, truncate } from "../../../../core/util.ts";
import { cancelAsk, markAskSent } from "../../../../kernel/asks/asks.ts";
import { settled } from "../../../../kernel/agent/command-gate/requests.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { onModuleSync } from "../../../../kernel/modules/sync.ts";
import { registerApprovalOwner } from "../../../../kernel/agent/commands/channel-points.ts";
import { commandCard } from "../cards/renderers/command-cards.ts";
import { applyCardMentions } from "../identity/lark-people.ts";
import { buildCard, closeInteraction, larkOwnerOpenId, larkPrivateChat, recordInteraction, sendLark, updateLarkCard } from "../messages/lark-send.ts";
// Only for the load order: lark-asks.ts loads the host first, so legacy-cards.ts has finished loading before the other hooks register in it.
import "../cards/lark-asks.ts";
import { registerLegacyCard, type LegacyCard } from "../cards/legacy-cards.ts";

/**
 * The command rules' approval cards in Feishu (kernel/agent/commands/command-gate.ts holds the asks and decides):
 * the approver's private card from the main bot, a pre-request's card in the business chat, and the card once settled.
 */
// Not gated by the module switch, as larkOwnerOpenId was read before: with the module off the web still
// takes an approver named lark:<owner> for the owner and offers him the wider grants.
registerApprovalOwner((app) => larkOwnerOpenId(app, "main"));

extend("lark", "commandApprovals", {
  approverIds(app, userId, name, bot) {
    const main = !bot || bot === "main";
    const openId = userId === OWNER ? larkOwnerOpenId(app, "main") : larkOpenIdOf(app, userId);
    if (!openId) throw new HttpError(400, `${name} 在 omem 里没有关联飞书账号，没法在卡片上批准`);
    const larkUser = one<{ id: string }>(app.db, "select user_id id from lark_people where bot_open_id = ? and user_id is not null limit 1", openId)?.id;
    if (!main && !larkUser) throw new HttpError(400, `机器人 ${bot} 认不出 ${name}：这张审批卡片改用主机器人发`);
    return { lark: main ? openId : larkUser!, larkIds: [openId, ...(larkUser ? [larkUser] : [])] };
  },
  async send(app, askId, c, runId) {
    if (!app.config.lark?.enabled || !c.lark) return;
    const sent = await sendLark({ userId: c.lark.id, userIdType: c.lark.idType, bot: "main" }, { card: buildCard(commandCard(app, c, runId) as never) });
    // The approver, and the owner, may press it.
    markAskSent(app, askId);
    recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: null, runId, purpose: "command-gate", allowed: [c.lark.id, ...(c.ownerLark && c.ownerLark !== c.lark.id ? [c.ownerLark] : [])], payload: { askId }, bot: "main" });
  },
  async sendPre(app, a) {
    let card = buildCard(commandCard(app, a.context, a.runId) as never) as Record<string, unknown>;
    if (!larkPrivateChat(app, a.chatId)) card = applyCardMentions(card, a.mentions.map((p) => ({ userId: p.lark, name: p.name, email: null })));
    let sent: { messageId: string };
    try {
      sent = await sendLark({ ...a.target, bot: a.bot }, { card });
    } catch (e) {
      cancelAsk(app, a.askId, "审批卡片没发出去");
      throw new HttpError(502, `审批卡片没发出去：${truncate((e as Error).message, 200)}`);
    }
    markAskSent(app, a.askId);
    recordInteraction(app, { messageId: sent.messageId, chatId: a.chatId, conversationId: null, runId: a.runId, purpose: "command-gate",
      allowed: a.allowed, payload: { askId: a.askId }, bot: a.bot ?? "main" });
    return sent;
  },
  async close(app, ask, c) {
    const row = one<{ id: string; message_id: string | null }>(app.db, "select id, message_id from card_interactions where purpose = 'command-gate' and json_extract(payload, '$.askId') = ? and message_id is not null order by created_at desc limit 1", ask.id);
    if (!row?.message_id) return;
    closeInteraction(app, row.id, ask.answeredBy ?? "");
    await updateLarkCard(row.message_id, buildCard(commandCard(app, c, ask.runId, settled(app, ask)) as never), c.pre?.bot ?? "main").catch(() => {});
  },
});

// Command approvals stay cards of their own in this batch (B4b moves their drawing, it does not make them questions):
// their asks keep the `command-gate` handler, whose card this file draws and whose clicks bot/actions/commands.ts
// answers with the same allowed list. Rebinding would hand the clicks to the generic question card instead.
export const commandLegacyCard: LegacyCard = { purpose: "command-gate", convert: () => null, click: (_row, action) => action };

const undo: (() => void)[] = [];
onModuleSync(enabled => {
  for (const remove of undo.splice(0)) remove();
  if (enabled.some(m => m.id === "lark")) undo.push(registerLegacyCard(commandLegacyCard));
});
