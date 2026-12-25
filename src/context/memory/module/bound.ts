import type { App } from "../../../core/app.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";

// 模块实现加载时绑定，定时回调在同步的来源上下文内排队。
export const bound: {
  scheduleMemoryReview?: (app: App) => Run[] | Promise<Run[]>;
  scheduleMemoryOrganize?: (app: App) => Run[] | Promise<Run[]>;
  scheduleDream?: (app: App) => Run | Promise<Run>;
} = {};
