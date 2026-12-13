import { supervisorCardAction } from "../../../../../loops/supervise/long-task-card.ts";
import { supervisorOperations } from "../../hooks/supervise.ts";
import type { CardActionContext, CardActionHandlers } from "./shared.ts";

export const actionHandlers = { supervisor: handleSupervisor } satisfies CardActionHandlers;

async function handleSupervisor({ app, inter, operatorUser, value }: CardActionContext) {
  const op = supervisorOperations[String(value?.action ?? "") as keyof typeof supervisorOperations];
  return supervisorCardAction(app, String(inter.payload.longTaskId), op, operatorUser());
}
