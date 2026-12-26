import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  schedules: [{
    id: "learning-digest", kind: "learning-digest", cron: "20 9 * * *", enabled: true, label: "学到了什么：每天早上一条通知，列出 omem 自己从上一条以来的变化——回扫提名和写成的、改过的技能和规则、新写和替换的记忆、Wiki 页、收进评测集的题、等你决定的（没有变化时不发）",
    run(app) {
      return import("../learning-digest.ts").then(m => m.learningDigestDue(app)).catch(async e => {
        const { recordIncident } = await import("../../../kernel/base/diagnostics/incidents.ts");
        await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) });
        console.warn(`[omem] 学到了什么的通知失败：${(e as Error).message}`);
      });
    },
  }],
};
