import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { bound } from "./bound.ts";

type LearnSchedule = NonNullable<ModuleManifest["schedules"]>[number] & { previous?: string[] };
const schedules: LearnSchedule[] = [{
  id: "learn", kind: "learn", cron: "12-59/15 * * * *", previous: ["*/15 * * * *"], enabled: true,
  label: "学习：每天按学习目标出新卡，到点提醒复习（没有学习目标时什么都不做）",
  run(app) {
    if (!bound.learningTick) throw new Error("学习模块的实现还没加载（src/app/module-code.ts）");
    return bound.learningTick(app);
  },
}];

export const data: Partial<ModuleManifest> = {
  runKinds: {
    tutor: async ctx => (await import("../jobs/cards.ts")).tutor(ctx),
    "learn-feed": async ctx => (await import("../jobs/cards.ts")).feedGoal(ctx),
  },
  schedules,
  pull: {
    enabledOnly: true,
    after: { cards: "runs", learn_goals: "cards", card_reviews: "run_scope" },
    tables: [
      { name: "cards", key: ["id"], newer: "due_at" },
      { name: "learn_goals", key: ["id"], newer: "updated_at" },
      { name: "card_reviews", key: ["card_id", "at", "user_id"] },
    ],
  },
};
