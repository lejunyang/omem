import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { bound } from "./bound.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    "work-state": async ctx => (await import("../work-state-job.ts")).runWorkState(ctx),
  },
  schedules: [{
    id: "work-state", kind: "work-state", cron: "50 2 * * *", enabled: true, label: "每晚整理工作近况和人物卡：按最近几周本人说过话的会话、打开的文档、编码、事项、会议和找助手做的事，更新个人空间的 state/work 页面，给有新消息、常打交道的人更新人物卡（people/；没有新材料时什么都不做）",
    run: async app => await bound.queueWorkState!(app),
  }],
};
