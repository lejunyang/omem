import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { slugify } from "../../core/util.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import { ask, scheduleIngest } from "../../kernel/agent/jobs.ts";
import type { App } from "../../core/app.ts";
import { createSpace, findSpace, getSpace, kindLabel, listSpaces, knowledgeFamily, relatedSpacesOfAll, relateSpaces, repositoryParent, setSpaceParent, unrelateSpaces, updateSpace } from "../../core/spaces.ts";
import { initRepository } from "../../kernel/base/repositories.ts";
import { hitLabel } from "../../context/search/present.ts";
import { planFor } from "../../context/search/plan/layers.ts";
import { search } from "../../context/search/search.ts";
import { importDirectory, importFile, bringText, importUrl, syncDirectorySpace } from "../../context/sources/import.ts";
import type { CliRuntime } from "./runtime.ts";
import { mergeSpace } from "../space-merge/index.ts";

export function sourceCommands(program: Command, { open, runJob, loadImportFormats }: CliRuntime) {
  const space = program.command("space").description("管理空间（领域隔离：个人 / 项目 / 代码仓库 / 学习 / 通用）");
  space
    .command("list")
    .description("列出空间")
    .action(async () => {
      const app = await open();
      const related = await relatedSpacesOfAll(app);
      for (const s of await listSpaces(app)) {
        const rel = (related.get(s.id) ?? []).filter((r) => !r.via).map((r) => r.space);
        console.log(`${s.id.padEnd(20)} ${kindLabel(s.kind).padEnd(6)} ${s.name}${s.parentId || s.businessParentId ? `  属于 ${s.parentId ?? s.businessParentId}` : ""}${s.rootPath ? `  ${s.rootPath}` : ""}${rel.length ? `  相关：${rel.join(", ")}` : ""}`);
      }
    });
  space
    .command("merge <from> <into>")
    .description("预览把前一个空间并入后一个，执行后删除原空间")
    .option("--dir <目录>", "把原空间的 Wiki 页放进这个目录")
    .option("--go", "执行合并或继续中断的合并")
    .action(async (from, into, o) => {
      const app = await open();
      const result = await mergeSpace(app, from, { into, dir: o.dir, dryRun: !o.go }, (await hostAccount(app)).userId, false);
      console.log(JSON.stringify(result, null, 2));
    });
  space
    .command("relate <a> <b>")
    .description("关联两个空间：在其中一个里工作时会一起查另一个（--remove 取消）")
    .option("-n, --note <text>", "是什么关系，如“调用 b 的订单接口”")
    .option("--remove", "取消关联（之后 Agent 不会再自动加回）")
    .action(async (a, b, o) => {
      const app = await open();
      if (o.remove) await unrelateSpaces(app, a, b, "owner");
      else await relateSpaces(app, a, b, { note: o.note, origin: "owner" });
      console.log(o.remove ? `已取消 ${a} 与 ${b} 的关联` : `已关联 ${a} 与 ${b}`);
    });
  space
    .command("parent <space> [business]")
    .description("把业务空间或代码仓库挂到上级业务空间下，省略上级表示移出")
    .action(async (id, business) => {
      const app = await open();
      const s = await setSpaceParent(app, id, business ?? null);
      const parent = s.parentId ?? s.businessParentId;
      console.log(parent ? `${id} 已归到 ${parent} 下` : `${id} 已移出`);
    });
  space
    .command("add <name>")
    .description("新建空间；--path 关联代码仓库或目录，--parent 挂到业务空间下")
    .option("--id <id>", "空间 id（默认由名称生成）")
    .option("--path <dir>", "关联目录（代码仓库）")
    .option("--kind <kind>", "personal | project | repo | learning | topic（通用）")
    .option("-d, --description <text>", "说明")
    .option("--exclude <patterns...>", "不导入的路径（前缀或 glob，如 docs/archive '**/*.lock'）")
    .option("--parent <space>", "上级业务空间")
    .option("--init", "新建一个空的 Git 仓库（--path 给位置，不给就在数据目录的 repos/<id>）")
    .action(async (name, o) => {
      const app = await open();
      let rootPath = o.path;
      if (o.parent && (o.init || o.kind === "repo")) await repositoryParent(app, o.parent);
      if (o.init) {
        const id = slugify(o.id || name);
        if (await findSpace(app, id)) throw new Error(`空间已存在：${id}`);
        rootPath = initRepository(app, o.path ? resolve(o.path) : id);
        console.log(`已新建仓库 ${rootPath}`);
      }
      const s = await createSpace(app, { id: o.id, name, kind: o.init ? "repo" : o.kind, rootPath, description: o.description, parentId: o.parent });
      if (o.exclude?.length) await updateSpace(app, s.id, { settings: { ...s.settings, exclude: o.exclude } });
      console.log(`已创建空间 ${s.id}`);
      if (s.rootPath) {
        await loadImportFormats(app);
        const r = await syncDirectorySpace(app, s.id, undefined, (await hostAccount(app)).userId);
        console.log(`已导入 ${r.created} 个文件（跳过 ${r.skipped.length}）`);
      }
    });
  space
    .command("sync <id>")
    .description("同步空间关联目录的最新内容")
    .option("--exclude <patterns...>", "设置不导入的路径（替换原有设置；已导入的会被移除）")
    .action(async (id, o) => {
      const app = await open();
      await loadImportFormats(app);
      if (o.exclude) await updateSpace(app, id, { settings: { ...(await getSpace(app, id)).settings, exclude: o.exclude } });
      const { syncSubmodules } = await import("../../kernel/agent/jobs.ts");
      const sub = await syncSubmodules(app, id, (t) => console.log(t));
      const r = await syncDirectorySpace(app, id, undefined, (await hostAccount(app)).userId);
      console.log(`新增 ${r.created}，更新 ${r.updated}，移除 ${r.removed}，未变 ${r.unchanged}${sub ? `；子模块 ${sub.ready}/${sub.total} 已检出` : ""}`);
    });

  program
    .command("add <input>")
    .description("保存材料：文件、目录、网址（含飞书文档），或用 - 从标准输入读文本")
    .option("-s, --space <id>", "空间", "personal")
    .option("-t, --title <title>", "标题（文本）")
    .option("--no-ingest", "只保存，不让助理整理")
    .action(async (input, o) => {
      const app = await open();
      if (input !== "-" && (existsSync(input) || /^https?:/.test(input))) await loadImportFormats(app);
      let ids: string[] = [];
      if (input === "-") {
        const text = readFileSync(0, "utf8");
        const r = await bringText(app, o.space, { title: o.title, text }, { userId: (await hostAccount(app)).userId });
        ids = [r.id];
        console.log(`已保存 ${r.id}`);
      } else if (/^https?:\/\//.test(input)) {
        const r = await importUrl(app, o.space, input, { user: (await hostAccount(app)).userId });
        ids = [...(r.status === "unchanged" ? [] : [r.id]), ...(r.related ?? [])];
        console.log(`${r.status} ${r.id}`);
        if (r.related?.length) console.log(`链接的文档：新增或更新 ${r.related.length} 篇`);
        for (const m of r.missing ?? []) console.log(`读不到：${m.title || m.url}（${m.error}）`);
      } else if (existsSync(input) && statSync(input).isDirectory()) {
        const r = await importDirectory(app, o.space, input, (await hostAccount(app)).userId);
        ids = r.sourceIds;
        console.log(`新增 ${r.created}，更新 ${r.updated}，未变 ${r.unchanged}，跳过 ${r.skipped.length}`);
      } else if (existsSync(input)) {
        const r = await importFile(app, o.space, input, { user: (await hostAccount(app)).userId });
        if (!r) return console.error("没有能读这种格式的解析器");
        ids = r.status === "unchanged" ? [] : [r.id];
        console.log(`${r.status} ${r.id}`);
      } else {
        const r = await bringText(app, o.space, { title: o.title, text: input }, { userId: (await hostAccount(app)).userId });
        ids = [r.id];
        console.log(`已保存 ${r.id}`);
      }
      if (o.ingest && ids.length) {
        const r = await runJob(async (a) => await scheduleIngest(a, o.space, ids) ?? { runId: null, reply: "本次没有需要等待的整理任务。" }, { stream: false });
        const summary = (r.output as { summary?: string }).summary;
        if (summary) console.log(summary);
      }
    });

  program
    .command("search <query...>")
    .description("检索材料、页面与记忆")
    .option("-s, --space <id>", "空间（默认全部）")
    .option("-n, --limit <n>", "数量", (v) => Number(v), 10)
    .option("-b, --branch <name>", "查代码仓库空间（--space）某个分支上的代码")
    .action(async (query: string[], o) => {
      const app = await open();
      let spaces: string[] | undefined = o.space ? await knowledgeFamily(app, o.space) : undefined;
      if (o.branch) {
        if (!o.space) throw new Error("--branch 要和 --space（代码仓库空间）一起用");
        const { indexBranch } = await import("../../loops/coding/branch/worktree-index.ts");
        const idx = await indexBranch(app, o.space, o.branch);
        console.log(`\x1b[2m分支 ${idx.branch}（${idx.commit.slice(0, 8)}）相对 ${idx.baseRef} 改了 ${idx.files} 个文件、删了 ${idx.deleted} 个\x1b[0m\n`);
        spaces = [o.space, idx.space];
      }
      const host = await hostAccount(app);
      const hits = await search(app, query.join(" "), { ...await planFor(app, { spaceId: o.space ?? host.spaceId }), userId: host.userId, spaces, limit: o.limit });
      for (const h of hits) {
        const where = h.type === "page" ? `[页面] ${h.spaceId}/${h.path}` : h.sourceId ? `[${h.sourceKind}] ${h.spaceId}:${h.uri}:${h.lineStart}` : `[${hitLabel(h)}] ${h.type === "profile" ? h.title : h.id}`;
        console.log(`\x1b[1m${where}\x1b[0m ${h.path && h.type !== "page" ? h.path : ""} \x1b[2m${h.via.join("+")}\x1b[0m\n  ${h.snippet.replace(/\n/g, "\n  ").slice(0, 300)}\n`);
      }
    });

  program
    .command("ask <question...>")
    .description("向助理提问或交代事情（会调查知识库、按需记录）")
    .option("-s, --space <id>", "空间", "personal")
    .option("-c, --conversation <id>", "延续对话")
    .action(async (question: string[], o) => {
      await runJob((app, userId) => ask(app, { userId, text: question.join(" "), spaceId: o.space, conversationId: o.conversation, channel: "cli" }), { answer: true });
    });
  return space;
}

export function syncCommand(program: Command, { open, loadImportFormats }: CliRuntime) {
  program
    .command("sync")
    .description("同步所有关联目录的空间")
    .action(async () => {
      const app = await open();
      await loadImportFormats(app);
      for (const s of await listSpaces(app))
        if (s.rootPath) {
          const { syncSubmodules } = await import("../../kernel/agent/jobs.ts");
          const sub = await syncSubmodules(app, s.id, (t) => console.log(`${s.id}: ${t}`));
          const r = await syncDirectorySpace(app, s.id, undefined, (await hostAccount(app)).userId);
          console.log(`${s.id}: 新增 ${r.created}，更新 ${r.updated}，移除 ${r.removed}${sub ? `；子模块 ${sub.ready}/${sub.total} 已检出` : ""}`);
        }
    });
}
