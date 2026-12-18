import { HttpError } from "../../core/util.ts";
import { consumerActive } from "../../kernel/modules/context-state.ts";

export const longTasksActive = () => consumerActive("supervise.long-tasks");
export function requireLongTasks() {
  if (!longTasksActive()) throw new HttpError(409, "长任务跟进未启用");
}
