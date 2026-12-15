import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    "memory-review": async ctx => (await import("../../../kernel/agent/jobs/periodic.ts")).reviewMemories(ctx),
    "memory-organize": async ctx => (await import("../jobs/review.ts")).organizeMemories(ctx),
    "dream": async ctx => (await import("../../../kernel/agent/jobs/periodic.ts")).dream(ctx),
  },
  schedules: [
    { id: "memory-review", kind: "memory-review", cron: "20 * * * *", enabled: true, label: "复核新写入的记忆：保留、改写或撤回（可配置成与写入不同的模型；一个空间攒够一批、或等满设定的小时数才复核，没有新记忆时什么都不做）",
      run: async app => (await import("../jobs/review.ts")).scheduleMemoryReview(app),
    },
    { id: "memory-organize", kind: "memory-organize", cron: "50 */2 * * *", enabled: true, label: "整理记忆目录：把还没归档的记忆放进目录，每周看一遍目录结构（拆、并、改名、补说明；没有新记忆时什么都不做）",
      run: async app => (await import("../jobs/review.ts")).scheduleMemoryOrganize(app),
    },
    { id: "dream", kind: "dream", cron: "30 3 * * *", enabled: true, label: "每晚整理记忆与页面：合并重复和存量整理写下的经验记忆、处理冲突与过期、按不足信号补漏（第一次只看最近 7 天；没有新的记忆、事项和对话时不做，变化不多时攒几晚再做）",
      async run(app) {
        const [{ hostAccount }, { createRun }] = await Promise.all([
          import("../../../kernel/identity/space-jobs.ts"), import("../../../kernel/agent/run/runs.ts"),
        ]);
        const { userId, spaceId } = hostAccount(app);
        return createRun(app, { kind: "dream", userId, spaceId, title: "整理记忆与页面" });
      },
    },
  ],
  pull: {
    after: { memory_folders: "space_relation_declines", memories: "memory_folders", memory_rejections: "chat_settings" },
    tables: [
      { name: "memory_folders", key: ["space_id", "path"], newer: "updated_at" },
      { name: "memories", key: ["id"], newer: "updated_at", local: ["embedding"] },
      { name: "memory_rejections", key: ["id"] },
    ],
  },
};
