import { dbAfter } from "../../../kernel/db/turn.ts";
import type { App } from "../../../core/app.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

/** Arms and judge calls run inside their replay or evaluation; one the worker picks up after a restart lost it. */
const interrupted = (what: string) => async () => { throw new Error(`${what}在服务重启时中断`); };

async function failed(app: App, e: unknown, what: string) {
  const { recordIncident } = await import("../../../kernel/base/diagnostics/incidents.ts");
  await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) });
  console.warn(`[omem] ${what}：${(e as Error).message}`);
}

export const data: Partial<ModuleManifest> = {
  runKinds: {
    replay: async ctx => (await import("../replay.ts")).runReplay(ctx),
    "replay-arm": interrupted("复盘"),
    "replay-judge": interrupted("复盘"),
    eval: async ctx => (await import("../evals/run.ts")).runEval(ctx),
    "eval-arm": interrupted("评测"),
    "eval-judge": interrupted("评测"),
  },
  schedules: [
    {
      id: "replay", kind: "replay", cron: "30 4 * * *", enabled: false, label: "夜间复盘：挑最近的问题回到提问时重答，基线和只改一处的变体对比，盲评后把结论用在记忆复核、材料级别和任务选型上（先给 replay-judge 选模型；每晚题数在设置 → 自检与复盘 里改）",
      // After the profile reviews (context/profiles/profile-jobs.ts); nothing runs until replay-judge has an AI.
      run(app) {
        void Promise.all([import("../replay.ts"), import("../../../kernel/identity/space-jobs.ts")])
          .then(([m, jobs]) => dbAfter(async () => m.scheduleReplays(app, {}, (await jobs.hostAccount(app)).userId)))
          .catch(e => dbAfter(() => failed(app, e, "夜间复盘排队失败")));
      },
    },
    {
      id: "eval-collect", kind: "eval-collect", cron: "50 4 * * *", enabled: true, label: "评测集收题：每晚把最近被本人纠正过、得到负面表情的问答收进评测集，标“助手挑的”，冻结当时引用的证据和外部查询的返回（每晚最多 3 题，不调模型）；顺手清掉过期的工具录像",
      // No model: the questions the owner corrected or reacted badly to (evals/cases.ts).
      run(app) {
        void import("../evals/cases.ts").then(m => dbAfter(() => m.collectNightly(app))).catch(e => dbAfter(() => failed(app, e, "评测集收题失败")));
      },
    },
  ],
  // Nightly replays and what they changed: still pulled while the module is off, in their old place.
  pull: {
    after: { replays: "file_variants", replay_effects: "replays" },
    tables: [
      { name: "replays", key: ["id"], newer: "coalesce(finished_at, at)" },
      { name: "replay_effects", key: ["id"], newer: "coalesce(resolved_at, at)" },
    ],
  },
};
