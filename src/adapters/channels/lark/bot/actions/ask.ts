import { rawCard, safeJson, loadLongTaskCard, type CardActionContext, type CardActionHandlers } from "./shared.ts";

export const actionHandlers = {
  "ask": handleAsk,
} satisfies CardActionHandlers;

async function handleAsk(context: CardActionContext) {
  const { app, inter, operator, operatorUser, action, value, named } = context;
  // A question, suggested step or approval (agents/asks.ts): answered here, no agent turn of its own.
  const { handleAskAction } = await import("../../cards/lark-asks.ts");
  const formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  const by = operatorUser() ?? operator;
  // A button beside the answer (ui.actions): it does its own thing and the question stays open, card as it is.
  const side = /^long-task:(pause|resume):([^:]+)$/.exec(String(value?.action ?? ""));
  if (String(value?.action ?? "") === "credential:join") {
    // A credential question's 进入群聊: the holder asks to be added to the group the question came from.
    const { joinCredentialChat } = await import("../../identity/lark-credential-confirm.ts");
    try {
      return { toast: { type: "success", content: await joinCredentialChat(app, String((inter.payload as { askId?: string }).askId ?? ""), operatorUser()) } };
    } catch (e) {
      return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
    }
  }
  if (side) {
    const { longTaskCardAction } = await loadLongTaskCard();
    return { toast: (await longTaskCardAction(app, { taskId: side[2], op: side[1] as "pause" | "resume", askId: String((inter.payload as { askId?: string }).askId ?? ""), userId: operatorUser() })).toast };
  }
  try {
    const r = await handleAskAction(app, inter.id, String((inter.payload as { askId?: string }).askId ?? ""), { name: named?.[1] ?? action.name, value, formValue }, by);
    return { toast: { type: "success", content: r.toast }, ...(r.card ? { card: rawCard(r.card) } : {}) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}
