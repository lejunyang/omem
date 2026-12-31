import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { createAsk, type Ask } from "../../asks/asks.ts";
import { hostAccount, requireHostAccount } from "../../identity/space-jobs.ts";

/** Both project and command installs go to the machine owner, even for another person's job. */
export async function askInstallation(app: App, job: string | null, question: string, context: Record<string, unknown>, repository: boolean) {
  const { userId } = await hostAccount(app);
  const labels = ["只允许这次", ...(repository ? ["允许这个仓库", "允许所有仓库"] : []), "不允许"];
  return createAsk(app, {
    userId, runId: null, conversationId: null, allowText: false, question,
    options: labels.map(label => ({ label })), context: job ? { ...context, blockingRunId: job } : context,
  });
}

export async function requireInstallDecision(app: App, ask: Ask, by: string, answer: Ask) {
  await requireHostAccount(app, by);
  if (ask.userId !== by || answer.choice === null || !ask.options[answer.choice])
    throw new HttpError(409, "请由这台机器的主人在原安装申请中选择。");
  return answer.choice;
}
