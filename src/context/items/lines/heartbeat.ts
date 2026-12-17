// 巡检里的共同的线（kernel/agent/jobs/periodic.ts 经这里调用）：工作线模块关着时不做。
// members/shared-lines.ts 的判断不动，开关在这一层判断。
import type { App } from "../../../core/app.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/** 同一件事挂到共同的线上，线的新变化按关注点告诉线上的人（members/shared-lines.ts sharedLinesDue）。 */
export async function sharedLinesDue(app: App): Promise<{ joined: number; told: number }> {
  if (!moduleEnabled("lines")) return { joined: 0, told: 0 };
  return (await import("../members/shared-lines.ts")).sharedLinesDue(app);
}
