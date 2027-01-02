import { missScoutCommand } from "./miss-scout.ts";
import { generateWiki } from "../../context/wiki/generate.ts";
import type { Command } from "commander";
import type { PageBrief } from "../../kernel/agent/jobs.ts";
import { createRun } from "../../kernel/agent/run/runs.ts";
import { asksBackfillCommand } from "./asks.ts";
import { listPages, readPage, syncWiki } from "../../context/wiki/store.ts";
import type { CliRuntime } from "./runtime.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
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
    .option("--branch <keys...>", "只调查所选材料分支，填本空间查到的 under")
    .action(async (sp, o) => {
      const r = await runJob((app, userId) => generateWiki(app, { userId, spaceId: sp, focus: o.focus, autoWrite: o.write, branches: o.branch }), { stream: false, children: true });
      if (!o.write) console.log(`规划运行 ${r.id}。可在 Wiki 的“规划/更新目录”里选择要写的页。`);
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
    .command("links <space>")
    .description("预检旧 Wiki 引用，核对后按相同条件和版本写成可读路径")
    .option("--moved-only", "只更新已跨空间移动的材料路径，保留其他链接")
    .option("--page <slug>", "只检查选中的页面，可重复", (slug: string, pages: string[]) => [...pages, slug], [])
    .option("--apply <revision>", "传本次预检给出的版本，页面或权限变化时重新预检")
    .option("--json", "输出预检统计和需要核对的位置")
    .action(async (space, o) => {
      const { convertPageLinks } = await import("../../context/wiki/pages/convert.ts");
      const app = await open();
      const r = await convertPageLinks(app, { space, user: (await hostAccount(app)).userId, pages: o.page, movedOnly: o.movedOnly, apply: o.apply });
      if (o.json) return void console.log(JSON.stringify(r));
      console.log(`已检查 ${r.scanned} 页，${r.applied ? "已更新" : "可更新"} ${r.changed} 页，${r.pageLinks} 处页链，${r.cites} 处材料引用。${r.issues.length} 处保留原样。`);
      for (const item of r.issues.slice(0, 30)) console.log(`${item.slug}.md 第 ${item.line} 行 · ${item.reason}`);
      if (!r.applied && r.changed) console.log(`尚未修改。确认后用相同的选项，加 --apply ${r.revision}`);
    });
  wiki
    .command("definitions <space>")
    .description("将已开启收录的空间里的旧口径纳入 Wiki，补上丢了的归属和文件，或核对手改的 Markdown。默认只预检")
    .option("--path <path>", "原口径路径，例如 数据/口径/结算/到账.md，可重复", (s: string, a: string[]) => [...a, s], [])
    .option("--sync", "校验并同步已纳入口径的磁盘修改，须指定 --path")
    .option("--apply <revision>", "传预检修订并按相同条件写入")
    .option("--json", "输出处理结果和需核对的路径")
    .action(async (space, o) => {
      const { migrateDefinitions } = await import("../../context/wiki/records/migrate.ts");
      const app = await open();
      const result = await migrateDefinitions(app, { space, user: (await hostAccount(app)).userId, paths: o.path, sync: o.sync, apply: o.apply });
      if (o.json) return void console.log(JSON.stringify(result));
      console.log(`已检查 ${result.scanned} 份，已同步 ${result.ready} 份，${result.applied ? "本次已写" : "本次可写"} ${result.changed} 份，需核对 ${result.issues.length} 份。`);
      if (result.bound || result.restored) console.log(`其中 ${result.bound} 份正文对得上，只补归属。${result.restored} 份文件丢了，按索引里的正文写回。`);
      for (const i of result.issues) console.log(`${i.path} · ${i.reason}`);
      if (!result.applied && result.changed) console.log(`确认后用相同选项，加 --apply ${result.revision}`);
    });
  wiki
    .command("export <space> <dir>")
    .description("导出有权读取的 Wiki 为 Markdown 目录，按最终路径改写页链，附带文件清单")
    .option("--include-space <space>", "一并导出的空间，可重复。多个空间各有自己的 wiki 目录", (id: string, ids: string[]) => [...ids, id], [])
    .option("--recipient <user>", "按接收者和当前用户都可读的范围导出，填用户 id")
    .option("--include-sources", "附带可离线提供的被引材料和口径。请先核对预检结果")
    .option("--repo-root <dir>", "主空间被引代码和文档的仓库根目录。未附带材料时可链接到已核实的本地文件")
    .option("--dry-run", "只预检引用和导出路径，不生成文件")
    .option("--json", "输出机器可读的统计与待核对的位置")
    .action(async (sp, dir, o) => {
      const { exportWiki } = await import("../../context/wiki/store.ts");
      const app = await open();
      const r = await exportWiki(app, sp, dir, {
        userId: (await hostAccount(app)).userId, recipient: o.recipient, includeSpaces: o.includeSpace,
        includeSources: o.includeSources, repoRoot: o.repoRoot, dryRun: o.dryRun,
      });
      if (o.json) return void console.log(JSON.stringify(r));
      console.log(`${r.dryRun ? "预检通过的页面" : "已导出"} ${r.pages} 页，附带 ${r.sources} 份材料，改写 ${r.pageLinks} 处页链和 ${r.links} 处材料引用。${r.dryRun ? "未生成文件。" : r.outDir}`);
      if (r.issues.length) {
        console.log(`共 ${r.issues.length} 处需核对（正文行号）。${r.issues.length > 30 ? "这里只列前 30 处，用 --json 查看全部。" : ""}`);
        for (const i of r.issues.slice(0, 30)) console.log(`${i.file}:${i.line}  ${i.message}`);
      }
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
