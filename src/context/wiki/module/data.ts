// The wiki module's runs, schedules and pulled tables. Names, crons and labels are the ones the core had:
// rows stored before (runs, schedules a person changed) carry on under this module.
import { dbAfter } from "../../../kernel/db/turn.ts";
import type { App } from "../../../core/app.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { bound } from "./bound.ts";

async function failed(app: App, e: unknown, what: string, plain = false) {
  const { recordIncident } = await import("../../../kernel/base/diagnostics/incidents.ts");
  await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) });
  if (plain) console.warn(`[omem] ${what}`, e);
  else console.warn(`[omem] ${what}：${(e as Error).message}`);
}

const pages = () => import("../jobs/pages.ts");
const distill = () => import("../distill.ts");

export const data: Partial<ModuleManifest> = {
  runKinds: {
    "wiki-plan": async ctx => (await pages()).planWiki(ctx),
    "wiki-write": async ctx => (await pages()).writeWiki(ctx),
    "wiki-lint": async ctx => (await pages()).lintWiki(ctx),
    "wiki-organize": async ctx => (await pages()).organizeWiki(ctx),
    // Investigating open questions, and the one-time move of old “还没查清” sections.
    "wiki-resolve": async ctx => (await import("../verify.ts")).runResolve(ctx),
    // A page the owner corrected: the same mistake looked for in the space's other pages.
    "wiki-sweep": async ctx => (await import("../corrections.ts")).runSweep(ctx),
    // Published pages looked at for ones that need not be pages of their own: a list, nothing is changed.
    "wiki-gate": async ctx => (await import("../outline/sweep.ts")).runSweep(ctx),
    distill: async ctx => (await distill()).runDistill(ctx),
    "distill-scout": async ctx => (await distill()).scout(ctx),
    "file-scout": async ctx => (await distill()).scout(ctx),
    "miss-scout": async ctx => (await distill()).scout(ctx),
  },
  schedules: [
    {
      id: "wiki-coverage", kind: "wiki-coverage", cron: "10 4 * * *", enabled: true, label: "每晚把尚未被页面引用的重点文档写进 Wiki（按统计信号排序，沿用规划、写作和核对）",
      async run(app) {
        if (!bound.runCoverage) throw new Error("Wiki 模块的实现还没加载（src/app/module-code.ts）");
        await bound.runCoverage(app, { nightly: true });
      },
    },
    {
      id: "miss-scout", kind: "miss-scout", cron: "30 4 * * *", enabled: false, label: "核查没搜到的问题：每晚最多 60 条新线索，每批 10 条、并行 2，每天默认最多 6 批（config.batchesPerDay 可调）",
      run(app) {
        void distill().then(async m => dbAfter(async () => {
          await m.queueLeads(app, true);
          await m.scheduleScout(app, Date.now(), { only: "miss-scout", force: true });
        })).catch(e => dbAfter(() => failed(app, e, "没搜到问题的核查排队失败", true)));
      },
    },
    {
      id: "wiki-resolve", kind: "wiki-resolve", cron: "40 5 * * *", enabled: true, label: "Wiki 夜间维护：提议合并重复页，优先查常读页面上的未决问题，长期没人读的页面上的旧问题不再追；按各来源的页面有没有人用，调整新页面的名额",
      run(app) {
        void import("../verify.ts").then(m => dbAfter(() => m.resolveNightly(app))).catch(e => dbAfter(() => failed(app, e, "夜间处理 Wiki 未决问题失败")));
        void import("../proposals/merge.ts").then(m => dbAfter(() => m.proposePageMerges(app))).catch(e => dbAfter(() => failed(app, e, "夜间提议合并重复页失败")));
        void import("../distill/page-sources.ts").then(m => dbAfter(() => m.reviewPageSources(app))).catch(e => dbAfter(() => failed(app, e, "按来源调整新页面的名额失败")));
      },
    },
  ],
  // Still pulled while the module is off, each in its old place.
  pull: {
    after: {
      wiki_questions: "ui_pages", wiki_coverage_tries: "wiki_questions", page_corrections: "wiki_coverage_tries",
      distill_nominations: "data_queries", distill_leads: "distill_nominations",
    },
    tables: [
      { name: "wiki_questions", key: ["id"], newer: "updated_at" },
      { name: "wiki_coverage_tries", key: ["space_id", "source_id", "at"] },
      { name: "page_corrections", key: ["id"], newer: "updated_at" },
      // What the sweep and the item role nominated to keep, and what the Wiki roles made of it (distill.ts).
      { name: "distill_nominations", key: ["id"], newer: "updated_at" },
      // Leads waiting for the lead check, and what it said of them.
      { name: "distill_leads", key: ["id"], newer: "max(created_at, coalesce(settled_at, ''))" },
      // Where each data definition's file is. records/pulled.ts checks it against the library once both are merged.
      { name: "definition_files", key: ["source_id"], newer: "updated_at" },
    ],
  },
};
