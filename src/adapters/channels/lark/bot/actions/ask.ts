import { currentBot } from "../../bot-context.ts";
import { supervisorOperations } from "../../hooks/supervise.ts";
import { intakeCardClick } from "../../hooks/intake-meetings.ts";
import { handleFirstLook } from "./rules-cards.ts";
import { MENTION_CONTINUE } from "../../hooks/rules-cards.ts";
import { rawCard, safeJson, loadLongTaskCard, type CardActionContext, type CardActionHandlers } from "./shared.ts";

export const actionHandlers = {
  "ask": handleAsk,
} satisfies CardActionHandlers;

async function handleAsk(context: CardActionContext) {
  const { app, inter, askHandler, operator, operatorUser, action, named } = context;
  let { value } = context;
  if (action.name === MENTION_CONTINUE) return handleFirstLook(context);
  // A question, suggested step or approval (agents/asks.ts): answered here, no agent turn of its own.
  const { handleAskAction, handleAskJoin } = await import("../../cards/lark-asks.ts");
  let formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  let name: string | undefined = named?.[1] ?? action.name;
  // Custom renderers use their own button values and field names. Route them by the question's handler.
  if (askHandler && !askCardClick(name, value, formValue)) {
    if (askHandler === "mention-reply") {
      const { draftCardClick } = await import("../../messages/mention-reply.ts");
      formValue = draftCardClick(name, formValue);
    } else if (askHandler === "mention-reply-rest") {
      name = "opt_0";
    } else if (askHandler === "supervisor") {
      const op = supervisorOperations[value?.action as keyof typeof supervisorOperations];
      if (op) value = { action: `long-task:${op}:${inter.payload.longTaskId}` };
    } else {
      ({ name, value, formValue } = intakeCardClick(askHandler, { name, value, formValue }));
    }
  }
  const member = await operatorUser();
  if (askHandler === "lark-guest-access" && (!member || inter.bot !== currentBot()))
    return { toast: { type: "error", content: "只有收到申请的成员可以审批" } };
  const by = member ?? operator;
  // A button beside the answer (ui.actions): it does its own thing and the question stays open, card as it is.
  const side = /^long-task:(pause|resume|end|detach|ai|wake|budget|brief):([^:]+)$/.exec(String(value?.action ?? ""));
  if (String(value?.action ?? "") === "credential:join") {
    // A credential question's 进入群聊: the holder asks to be added to the group the question came from.
    const { joinCredentialChat } = await import("../../identity/lark-credential-confirm.ts");
    try {
      return { toast: { type: "success", content: await joinCredentialChat(app, String((inter.payload as { askId?: string }).askId ?? ""), await operatorUser()) } };
    } catch (e) {
      return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
    }
  }
  if (String(value?.action ?? "") === "ask:join") {
    // A question asked for someone else: the person asked wants to read the group it came from first.
    try {
      const { content, card } = await handleAskJoin(app, inter.id, String(inter.payload.askId ?? ""), await operatorUser());
      return { toast: { type: "success", content }, card: rawCard(card) };
    } catch (e) {
      return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
    }
  }
  if (side) {
    const { longTaskCardAction } = await loadLongTaskCard();
    return { toast: (await longTaskCardAction(app, { taskId: side[2], op: side[1] as "pause" | "resume", askId: String((inter.payload as { askId?: string }).askId ?? ""), userId: await operatorUser() })).toast };
  }
  try {
    const r = await handleAskAction(app, inter.id, String((inter.payload as { askId?: string }).askId ?? ""), { name, value, formValue }, by);
    return { toast: { type: "success", content: r.toast }, ...(r.card ? { card: rawCard(r.card) } : {}) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}

/** A click the question's own card makes: an option, approve / reject, its text answer, a ui.actions value, or its form fields. */
function askCardClick(name: string | undefined, value: any, formValue: unknown) {
  if (/^(opt_\d+|answer|approve|reject)$/.test(name ?? "")) return true;
  if (/^(ask:\d+|ask:join|long-task:.+|credential:join)$/.test(String(value?.action ?? ""))) return true;
  return typeof formValue === "object" && !!formValue && Object.keys(formValue).some((k) => /^[fcn]_/.test(k));
}
