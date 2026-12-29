import { rawCard, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { buildCard, closeInteraction } from "../../messages/lark-send.ts";
import { commandDecisionCard } from "../../cards/renderers/command-cards.ts";

export const actionHandlers = {
  "command-gate": handleCommandGate,
} satisfies CardActionHandlers;

async function handleCommandGate(context: CardActionContext) {
  const { app, inter, operator, operatorUser, value } = context;
  // A command held by the command rules, waiting for its approver (agents/command-gate.ts).
  const { decideCommandCard } = await import("../../../../../kernel/agent/commands/command-gate.ts");
  const act = String(value?.action ?? "");
  const approve = ["approve", "approve-follow", "run", "always", "effect-read", "effect-write"].includes(act);
  try {
    const card = await commandDecisionCard(app, await decideCommandCard(app, inter.payload as { askId?: string }, approve, await operatorUser() ?? `lark:${operator}`, approve ? act : undefined));
    await closeInteraction(app, inter.id, operator);
    return { toast: { type: "success", content: approve ? "已批准" : "已拒绝" }, card: rawCard(buildCard(card as never)) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}
