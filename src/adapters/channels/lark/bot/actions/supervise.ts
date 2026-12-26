import { supervisorOperations } from "../../hooks/supervise.ts";
import { loadLongTaskCard, type CardActionContext, type CardActionHandlers } from "./shared.ts";

export const actionHandlers = { supervisor: handleSupervisor } satisfies CardActionHandlers;

async function handleSupervisor({ app, inter, operatorUser, value }: CardActionContext) {
  const { supervisorCardAction } = await loadLongTaskCard();
  const op = supervisorOperations[String(value?.action ?? "") as keyof typeof supervisorOperations];
  return supervisorCardAction(app, String(inter.payload.longTaskId), op, await operatorUser());
}
