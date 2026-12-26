import { seqMap } from "../../core/seq.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import type { App } from "../../core/app.ts";
import { consumers } from "./consumers.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { brief: true; supervisor: true }
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { brief: true; supervise: true }
}

// 手工触发简报时同步排队；在组装时绑定，清单不提前加载运行系统。
export const superviseJobs: { queueBrief?: (app: App) => unknown } = {};

export const superviseModule: ModuleManifest = {
  id: "supervise", label: "简报与长任务", description: "工作日简报、每周周报和长任务跟进；关闭后保留已有记录和普通巡检",
  modelTasks: () => [
    { id: "brief:brief", label: "日报和周报", lane: "P2" },
    { id: "supervise:supervisor", label: "长任务跟进", lane: "P1" },
  ],
  adopts: { roles: ["brief", "supervisor"], runKinds: ["brief", "supervise"], schedules: ["brief", "weekly-report"] },
  roles: ["brief", "supervisor"].map(name => ({ name, group: "work", file: new URL(`./roles/${name}.md`, import.meta.url) })),
  consumers: consumers.filter(c => c.id !== "heartbeat" && c.id !== "wake"),
  runKinds: {
    supervise: async ctx => (await import("./supervisor.ts")).runSupervisor(ctx),
    brief: async ctx => {
      if (ctx.run.input.mode === "weekly") return (await import("./weekly-report.ts")).weeklyReport(ctx);
      const { dailyBrief } = await import("./daily-brief.ts");
      const { knowledgeReadHandlers } = await import("../../kernel/channels/points.ts");
      return dailyBrief(ctx, async (app, since) => (await seqMap(knowledgeReadHandlers(), async h => await h?.readsSince(app, since) ?? "")).filter(Boolean).join("；"));
    },
  },
  // 只有专用闹钟归本模块；普通 wake、共同巡检和已派出去的编码运行不随督办关停。
  runInputKeys: ["supervisorTimer"],
  askHandlers: ["supervisor", "supervisor-brief", "supervisor-questions", "supervisor-ai"],
  routes: {
    legacy: ["POST /api/long-tasks"],
    rules: { "POST /api/long-tasks": "self" },
    async register(server, app, who) { (await import("./long-tasks-http.ts")).registerLongTaskCreate(server, app, who); },
  },
  extends: { beforeWorkRecovery: [async app => (await import("./state.ts")).recoverLongTasks(app)] },
  toolMarks: { handIn: ["supervise_report"] },
  schedules: [
    { id: "brief", kind: "brief", cron: "45 8 * * 1-5", enabled: false, label: "工作日早上的简报：今天最要紧的、替你备好的、清单里没有的变化；早上的“今天”开着时是那张卡的开头一段，不单独发", run: async app => await superviseJobs.queueBrief!(app) },
    { id: "weekly-report", kind: "weekly-report", cron: "0 17 * * 5", enabled: true, label: "周报：每周五下午把这周的关注、事项和流程、编码、会议、指标和本人近况写成个人空间里的 周报/<年>-W<周>.md，发一条不急的通知；本人在文件里改过的地方，下周照着写", async run(app) {
      try { return await (await import("./weekly-report.ts")).scheduledWeeklyReport(app); }
      catch (e) {
        await (await import("../../kernel/base/diagnostics/incidents.ts")).recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) });
        console.warn(`[omem] 周报排队失败：${(e as Error).message}`);
      }
    } },
  ],
};
