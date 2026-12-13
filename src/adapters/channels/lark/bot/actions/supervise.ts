import { supervisorCardAction } from "../../../../../loops/supervise/long-task-card.ts";
import { supervisorOperations } from "../../hooks/supervise.ts";
import type { CardActionContext, CardActionHandlers } from "./shared.ts";

export const actionHandlers = { supervisor: handleSupervisor } satisfies CardActionHandlers;

async function handleSupervisor({ app, inter, operatorUser, value }: CardActionContext) {
  const op = supervisorOperations[String(value?.action ?? "") as keyof typeof supervisorOperations];
  if (!op) return { toast: { type: "error", content: "未知的长任务操作" } };
  return supervisorCardAction(app, String(inter.payload.longTaskId), op, operatorUser());
}
