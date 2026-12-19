import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

/** 精读本身常驻，定时任务只负责把候选交给人决定。 */
export const readingModule: ModuleManifest = {
  id: "reading",
  label: "精读档位提议",
  schedules: [{
    id: "reading-store", kind: "reading-store", cron: "15 9 * * 1", enabled: true,
    label: "每周汇总长期没有读出结果的群聊，提议改为只入库",
    run: async app => (await import("./reading-store.ts")).proposeReadingStore(app),
  }],
};
