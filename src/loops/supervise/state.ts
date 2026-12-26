import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { consumerActive } from "../../kernel/modules/context-state.ts";

export const longTasksActive = () => consumerActive("supervise.long-tasks");
export function requireLongTasks() {
  if (!longTasksActive()) throw new HttpError(409, "长任务跟进未启用");
}

/** 先认领先前的工作，再由通用恢复判断哪些交办需要叫醒原助手。 */
export async function recoverLongTasks(app: App) {
  if (!longTasksActive()) return;
  const { backfillAutoFollow } = await import("./auto-follow.ts");
  await backfillAutoFollow(app);
  const repeated = await (await import("./supervisor-report.ts")).sweepRepeatedQuestions(app);
  if (repeated) console.log(`[omem] 长任务：关掉 ${repeated} 张重复提问的旧卡片，同一个问题只留最新的一张`);
}
