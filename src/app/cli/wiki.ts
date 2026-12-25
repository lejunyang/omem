import { missScoutCommand } from "./miss-scout.ts";
import { generateWiki } from "../../context/wiki/generate.ts";
import type { Command } from "commander";
import type { PageBrief } from "../../kernel/agent/jobs.ts";
import { createRun } from "../../kernel/agent/run/runs.ts";
import { asksBackfillCommand } from "./asks.ts";
import { listPages, readPage, syncWiki } from "../../context/wiki/store.ts";
import type { CliRuntime } from "./runtime.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export function wikiCommands(program: Command, { open: openLibrary, runJob: runAnyJob }: CliRuntime) {
  // The wiki module's commands (src/context/wiki/module.ts): refused while it is off, as cli-main.ts does for a
  // module's own. asks-backfill writes the search's asks and stays available.
  const open = async () => {
    const app = await openLibrary();
    if (!moduleEnabled("wiki")) {
      console.error("模块 wiki 已关闭");
      app.db.close();
      process.exit(1);
    }
    return app;
  };
  const runJob: CliRuntime["runJob"] = async (make, opts) => {
    (await open()).db.close();
    return runAnyJob(make, opts);
  };
  const wiki = program.command("wiki").description("Wiki：规划、写作、检查");
  asksBackfillCommand(wiki.command("asks-backfill"), openLibrary, runAnyJob);
  missScoutCommand(wiki.command("miss-scout"), open, runJob);
  wiki
    .command("plan <space>")
    .description("调查空间并规划目录，随后逐页写作")
    .option("-f, --focus <text>", "重点或用户")
    .option("--no-write", "只规划不写")
    .action(async (sp, o) => {
      const r = await runJob((app, userId) => generateWiki(app, { userId, spaceId: sp, focus: o.focus, autoWrite: o.write }), { stream: false, children: true });
      console.log((r.output as { summary?: string }).summary ?? "");
    });
  wiki
    .command("write <space> <slug>")
    .description("写/重写一页")
    .requiredOption("--title <title>")
    .requiredOption("-q, --question <text>", "用户问题")
    .option("--outline <text>", "讲解路线", "")
    .option("--entry <paths...>", "调查入口")
    .action(async (sp, slug, o) => {
      const brief: PageBrief = { slug, title: o.title, kind: "guide", question: o.question, outline: o.outline, entry_points: o.entry ?? [] };
      const r = await runJob((app, userId) => createRun(app, { userId, kind: "wiki-write", spaceId: sp, title: `写作：${o.title}`, input: { brief } }), { stream: false });
      console.log((r.output as { summary?: string }).summary ?? "");
    });
  wiki
    .command("lint <space>")
    .description("检查并修正引用材料已变化的页面")
    .action(async (sp) => {
      const r = await runJob((app, userId) => createRun(app, { userId, kind: "wiki-lint", spaceId: sp, title: "检查受影响页面" }), { stream: false });
      console.log((r.output as { summary?: string }).summary ?? "");
    });
  wiki
    .command("move <space> <from> <to>")
    .description("移动或改名一页；整个目录写成 cases/ kb/cases/（旧路径的链接会自动指到新位置）")
    .action(async (sp, from, to) => {
      const { movePages } = await import("../../context/wiki/store.ts");
      const r = await movePages(await open(), sp, [{ from, to }], { actor: "user" });
      console.log(`已移动 ${r.moved.length} 页，改了 ${r.linksFixed} 个页面里的链接。${r.sections.map((s) => `栏目「${s.name}」的目录跟着改成 ${s.to}/。`).join("")}`);
    });
  wiki
    .command("organize <space>")
    .description("把顶层散落、挤在一个目录里的页面整理进合适的目录（wiki-organizer 角色）")
    .action(async (sp) => {
      const r = await runJob((app, userId) => createRun(app, { userId, kind: "wiki-organize", spaceId: sp, title: "整理 Wiki 目录" }), { stream: false });
      console.log((r.output as { summary?: string }).summary ?? "");
    });
  wiki
    .command("export <space> <dir>")
    .description("把 Wiki 导出成普通 Markdown 目录（页面互链、材料引用改成仓库内相对链接，适合提交到仓库或在 GitHub 上看）")
    .option("--repo-root <dir>", "引用材料所在的仓库根目录（默认是空间关联的目录）")
    .action(async (sp, dir, o) => {
      const { exportWiki } = await import("../../context/wiki/store.ts");
      const r = await exportWiki(await open(), sp, dir, { repoRoot: o.repoRoot });
      console.log(`已导出 ${r.pages} 页到 ${r.outDir}，${r.links} 处材料引用改成了相对链接。`);
    });
  wiki
    .command("show <space> [slug]")
    .description("列出页面或打印一页")
    .action(async (sp, slug) => {
      const app = await open();
      await syncWiki(app, sp);
      if (!slug) for (const p of await listPages(app, sp)) console.log(`${p.slug.padEnd(32)} ${p.title}${p.staleSources ? `  (${p.staleSources} 个引用材料已变化)` : ""}`);
      else {
        const p = await readPage(app, sp, slug);
        console.log(`# ${p.meta.title}\n\n${p.body}`);
      }
    });
}
