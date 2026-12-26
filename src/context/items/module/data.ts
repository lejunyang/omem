// 事项模块的运行和定时。名字、cron 和标签照核心原样：之前存下的运行和改过的定时接着由本模块处理。
import { dbAfter } from "../../../kernel/db/turn.ts";
import type { App } from "../../../core/app.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

const periodic = () => import("../../../kernel/agent/jobs/periodic.ts");

const schedules: ModuleManifest["schedules"] = [
  {
    id: "item-digest", kind: "item-digest", cron: "30 9 * * *", enabled: true, label: "事项清点：每天一张卡片，列出自动收尾的和明天过期的，可逐条保留或恢复（没有变化时不发；开着“今天”时你的这部分进那张卡，不单独发）",
    run(app: App) {
      void periodic().then(m => dbAfter(() => m.itemDigestDue(app))).catch(async (e) => dbAfter(async () => {
        const { recordIncident } = await import("../../../kernel/base/diagnostics/incidents.ts");
        await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) });
        console.warn("[omem] 事项清点失败：", (e as Error).message);
      }));
    },
  },
  {
    id: "item-provider-sync", kind: "item-provider-sync", cron: "8-59/10 * * * *", enabled: true, label: "同步订阅的外部事项和已授权的状态回写",
    run(app: App) {
      void import("../providers.ts").then(m => dbAfter(() => m.syncItemProviders(app))).catch(e => console.warn("[omem] 事项同步失败", e));
    },
  },
];

export const data: Partial<ModuleManifest> = {
  runKinds: {
    // 到期前看一眼、看看哪些已经办了，和“从这件事学习”（situations/teaching.ts）共用这个运行种类。
    "item-settle": async ctx => (await periodic()).settleItems(ctx),
    "item-deadline-check": async ctx => (await import("../changes/deadline-check.ts")).runDeadlineCheck(ctx),
  },
  schedules,
};
