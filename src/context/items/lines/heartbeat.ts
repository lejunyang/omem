// 巡检里的共同的线（kernel/agent/jobs/periodic.ts 经这里调用）：工作线种类关着（模块关着或 context.disabled）时不做。
// members/shared-lines.ts 的判断不动，开关在这一层判断。
import type { App } from "../../../core/app.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";

/** 主人不在了的线先换人（members/line-handover.ts），再把同一件事挂到共同的线上、把线的新变化按关注点告诉线上的人（members/shared-lines.ts sharedLinesDue）。 */
export async function sharedLinesDue(app: App, runId?: string): Promise<{ joined: number; told: number }> {
  if (!contextActive("lines")) return { joined: 0, told: 0 };
  await (await import("../members/line-handover.ts")).handOverLines(app);
  const result = await (await import("../members/shared-lines.ts")).sharedLinesDue(app);
  if (runId && app.config.work.teamLines.ask !== "off") {
    await (await import("../members/team-line-ask.ts")).askTeamLines(app, runId);
  }
  return result;
}
