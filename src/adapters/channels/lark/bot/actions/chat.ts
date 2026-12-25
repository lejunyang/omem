import { run, dbTurn, dbAfter } from "../../../../../core/db.ts";
import { OWNER } from "../../../../../core/users.ts";
import { findThread } from "../../../../../kernel/agent/session/threads.ts";
import { rawCard, safeJson, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { buildCard, closeInteraction } from "../../messages/lark-send.ts";
import { chooseRewrite } from "../../cards/pair-rewrite.ts";

export const actionHandlers = {
  "guest-approval": handleGuestApproval,
  model: handleModelAction,
  "pair-rewrite": chooseRewrite,
} satisfies CardActionHandlers;

async function handleGuestApproval(context: CardActionContext) {
  const { app, inter, operator, value } = context;
  // A guest the gatekeeper refused (lark-guest.ts): the owner lets this message through or not.
  const { decideGuest, guestApprovalCard } = await import(".././lark-guest.ts");
  const a = inter.payload as import(".././lark-guest.ts").GuestApproval;
  const approve = (value as { action?: string } | undefined)?.action === "approve";
  await closeInteraction(app, inter.id, operator);
  try {
    await decideGuest(app, a, approve, operator);
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
  return { toast: { type: "success", content: approve ? "已同意，正在处理" : "已忽略" }, card: rawCard(buildCard(guestApprovalCard(a, approve ? "approved" : "declined", { at: new Date().toISOString(), timeZone: app.config.timezone }))) };
}

export async function isConversationModelCard({ app, inter, action, value }: Pick<CardActionContext, "app" | "inter" | "action" | "value">) {
  if (!inter.conversationId || !await findThread(app, inter.conversationId)) return false;
  const buttonAction = value as { action?: string } | undefined;
  const formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  return inter.purpose === "model" || buttonAction?.action?.startsWith("model:") || (typeof formValue === "object" && formValue !== null && "modelText" in formValue);
}

async function handleModelAction(context: CardActionContext) {
  const { app, inter, operator, operatorUser, action, value } = context;
  // The /model card changes the thread's model settings directly; no agent turn.
  const formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  const userId = await operatorUser();
  if (userId !== OWNER) return { toast: { type: "warning", content: "用 /agent 或 /model 更改你在本会话的 AI" } };
  const { applyModelCard } = await import(".././lark-model-card.ts");
  const r = await applyModelCard(app, inter.conversationId!, { value, formValue });
  if (r.probe) {
    const { allProfiles } = await import("../../../../../core/config.ts");
    const { probeProfile, saveProbe } = await import("../../../../../loops/improve/probe.ts");
    const t = (await findThread(app, inter.conversationId!))!;
    const id = t.settings.profile ?? app.config.agents.default ?? allProfiles(app.config)[0]?.id;
    const p = allProfiles(app.config).find((x) => x.id === id);
    if (p) void dbTurn(() => probeProfile(p, app, userId)).then((probe) => dbAfter(async () => { if (!probe.error) await saveProbe(app, id, probe); }));
  }
  await run(app.db, "update card_interactions set status = 'done', handled_at = datetime('now'), handled_by = ? where id = ?", operator, inter.id);
  return { card: rawCard(r.card), toast: { type: "success", content: r.toast } };
}
