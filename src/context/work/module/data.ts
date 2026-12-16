import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    "work-state": async ctx => (await import("../work-state-job.ts")).runWorkState(ctx),
  },
  schedules: [{
    id: "work-state", kind: "work-state", cron: "50 2 * * *", enabled: true, label: "每晚整理工作近况和人物卡：按最近几周本人说过话的会话、打开的文档、编码、事项、会议和找助手做的事，更新个人空间的 state/work 页面，给有新消息、常打交道的人更新人物卡（people/；没有新材料时什么都不做）",
    async run(app) {
      const [{ hostAccount, isHostJob }, { listRuns, createRun }] = await Promise.all([
        import("../../../kernel/identity/space-jobs.ts"),
        import("../../../kernel/agent/run/runs.ts"),
      ]);
      const { userId, spaceId } = hostAccount(app);
      if (["running", "queued"].some(status => listRuns(app, { kind: "work-state", status, spaceId }).some(r => isHostJob(app, r)))) return;
      createRun(app, { kind: "work-state", userId, spaceId, title: "整理工作近况与人物卡" });
    },
  }],
};
