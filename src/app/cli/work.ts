import { Option, type Command } from "commander";
import { createRun, getRun } from "../../kernel/agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { getSpace } from "../../core/spaces.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { itemScope } from "../../context/items/access.ts";
import { ITEM_KINDS, listItems, upsertItem } from "../../context/items/store.ts";
import { listMemories } from "../../context/memory/store.ts";
import { requireOpenClass } from "../../kernel/modules/context-classes.ts";
import { requireCliContext } from "./open.ts";
import type { CliRuntime } from "./runtime.ts";

export function workCommands(program: Command, { open, runJob }: CliRuntime) {
  program
    .command("items")
    .description("查看事项")
    .option("-a, --all", "包括已完成")
    .action(async (o) => {
      const app = requireCliContext(await open(), "items");
      const { userId } = await hostAccount(app);
      for (const i of await listItems(app, { ...await itemScope(app, userId), status: o.all ? "all" : "active", openClasses: true }))
        console.log(`${i.id}  [${i.kind}/${i.status}] ${i.title}${i.dueAt ? `  截止 ${i.dueAt}` : ""}${i.remindAt ? `  提醒 ${i.remindAt}` : ""}${i.waitingOn ? `  等待 ${i.waitingOn}` : ""}`);
    });
  program
    .command("todo <title...>")
    .description("新建待办/提醒")
    .option("--remind <iso>", "提醒时间（ISO）")
    .option("--due <iso>", "截止时间（ISO）")
    .addOption(new Option("--kind <kind>", "事项类型").choices(ITEM_KINDS).default("todo"))
    .action(async (title: string[], o) => {
      const app = requireCliContext(await open(), "items");
      requireOpenClass("items", { kind: o.kind }, "建工作线");
      const i = await upsertItem(app, undefined, { ...await hostAccount(app), title: title.join(" "), kind: o.kind, remindAt: o.remind, dueAt: o.due }, "user");
      console.log(`已创建 ${i.id}`);
    });

  program
    .command("memory")
    .description("列出当前有效的记忆")
    .option("-s, --space <id>")
    .action(async (o) => {
      const app = requireCliContext(await open(), "memory");
      for (const m of await listMemories(app, { viewer: (await hostAccount(app)).userId, spaceId: o.space, status: "active" })) console.log(`${m.id}  [${m.kind}] ${m.subject ? m.subject + "：" : ""}${m.content}`);
    });

  program
    .command("delegate <space> <task...>")
    .description("交办编码：每个仓库一个独立 worktree 实现 → 检查 → 独立评审")
    .option("--check <command>", "检查命令（对所有仓库生效）")
    .option("--repos <ids>", "一起改的仓库空间，逗号分隔（默认就是 <space>；<space> 可以是项目空间）")
    .option("--from-branch <name>", "在已有分支上继续开发（worktree 从该分支开始，而不是当前 HEAD）")
    .action(async (sp, task: string[], o) => {
      const repos = o.repos ? String(o.repos).split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const fromBranches = o.fromBranch ? Object.fromEntries((repos ?? [sp]).map((id) => [id, String(o.fromBranch)])) : undefined;
      const r = await runJob((app, userId) => createRun(app, { userId, kind: "code", spaceId: sp, title: task.join(" ").slice(0, 80), input: { task: task.join(" "), checkCommand: o.check, repos, fromBranches } }), { stream: false });
      const out = r.output as { diffStat?: string; review?: string; verdict?: string };
      console.log(`${out.diffStat ?? ""}\n\n${out.review ?? ""}\n\n结论：${out.verdict ?? r.status}\n运行 id：${r.id}`);
    });

  program
    .command("review-branch <space> <branch>")
    .description("评审已有分支：检出到独立工作区，取它从基线分叉以来的改动，由评审负责人按改动定评审项（只出意见，不改代码）")
    .option("--base <name>", "对照的基线分支（默认 origin 的默认分支）")
    .option("--repos <ids>", "分支所在的几个仓库空间，逗号分隔（默认就是 <space>；<space> 可以是项目空间）")
    .option("--task <text>", "需求说明和评审要求")
    .option("--read <ids>", "评审者还要读的空间，逗号分隔（需求文档、迁移的源仓库、案例所在的空间）")
    .option("--no-fetch", "不先从 origin 拉取")
    .action(async (sp: string, branch: string, o) => {
      const repos = o.repos ? String(o.repos).split(",").map((s) => s.trim()).filter(Boolean) : [sp];
      const { createBranchReview } = await import("../../loops/coding/code.ts");
      const r = await runJob((app, userId) => createBranchReview(app, { space: sp, repos, branch, base: o.base, task: o.task, fetch: o.fetch, readSpaces: o.read ? String(o.read).split(",").map((s) => s.trim()).filter(Boolean) : undefined }, null, userId), { stream: false });
      const out = r.output as { diffStat?: string; review?: string; verdict?: string; reviewLead?: { summary?: string } };
      console.log(`${out.diffStat ?? ""}\n\n${out.review ?? ""}\n\n${out.reviewLead?.summary ? `负责人：${out.reviewLead.summary}\n` : ""}结论：${out.verdict ?? r.status}\n运行 id：${r.id}`);
    });

  program
    .command("digest [space]")
    .description("整理已入库的存量材料：--mode triage 按标题和开头分级，--mode digest 精读重点和一般的材料成知识页、标注和记忆；不带参数看进度")
    .option("--mode <mode>", "triage 或 digest")
    .option("--title <text>", "这批是什么")
    .option("--goal <text>", "想从这批材料里得到什么")
    .option("--agent <name>", "经验写给哪个 Agent 档案")
    .option("--chat <id>", "只整理这个会话")
    .option("--title-contains <text>", "标题包含")
    .option("--wiki-path <text>", "飞书知识库名或目录路径包含")
    .option("--kind <kind>", "doc / chat / …")
    .option("--parallel <n>", "同时跑几批", Number)
    .option("--batch <n>", "每批最多几份", Number)
    .option("--chars <n>", "整理时每批附上的正文字数", Number)
    .option("--after <job>", "等这个任务做完再开始")
    .option("--pace <job>", "按 --parallel / --batch / --chars / --after 调整已有任务")
    .option("--pause <job>", "暂停任务")
    .option("--resume <job>", "继续任务")
    .option("--stop <job>", "停止任务")
    .action(async (sp: string | undefined, o) => {
      const app = await open();
      const d = await import("../../context/memory/digest.ts");
      const { userId } = await hostAccount(app);
      const control = o.pause ? ["paused", o.pause] : o.resume ? ["active", o.resume] : o.stop ? ["stopped", o.stop] : null;
      const pace = { parallel: o.parallel, batch: o.batch, chars: o.chars, after: o.after };
      if (o.pace) await d.updateDigestJob(app, userId, o.pace, pace);
      else if (control) await d.setDigestStatus(app, userId, control[1], control[0] as "active");
      else if (sp) {
        if (!o.mode) throw new Error("要整理时给出 --mode triage 或 --mode digest");
        await d.createDigestJob(app, userId, { mode: o.mode, space: sp, title: o.title, goal: o.goal ?? "", agent: o.agent, ...pace, filter: { chat_id: o.chat, title_contains: o.titleContains, wiki_path_contains: o.wikiPath, kind: o.kind } });
      }
      console.log(await d.digestStatusText(app, await d.digestsFor(app, userId)));
      if (sp && !control && !o.pace) console.log("\n任务在后台服务里一批一批地跑（定时任务 digest，每 10 分钟补排）。");
    });

  program
    .command("branches <space>")
    .description("代码仓库空间的分支，以及按分支检索用的索引")
    .option("--fetch", "先从 origin 拉取全部分支")
    .option("--index <name>", "给一个分支建（或更新）检索索引")
    .option("--base <name>", "建索引时对照的基线分支")
    .option("--drop <name>", "删掉一个分支的检索索引")
    .action(async (sp: string, o) => {
      const app = await open();
      const { branchIndexes, dropWorktreeSpace, indexBranch } = await import("../../loops/coding/branch/worktree-index.ts");
      const { defaultBaseRef, fetchBranch, listBranches } = await import("../../core/git.ts");
      const root = (await getSpace(app, sp)).rootPath;
      if (!root) throw new Error(`空间 ${sp} 没有关联 Git 仓库`);
      if (o.fetch) fetchBranch(root, "*");
      if (o.index) {
        const r = await indexBranch(app, sp, o.index, { base: o.base });
        return void console.log(`分支 ${r.branch} 的索引${r.refreshed ? "已更新" : "已是最新"}（空间 ${r.space}，${r.commit.slice(0, 8)}，相对 ${r.baseRef}）：${r.files} 个文件，删除 ${r.deleted} 个`);
      }
      if (o.drop) {
        const s = (await branchIndexes(app, sp)).find((x) => x.settings.branch === o.drop);
        if (!s) throw new Error(`没有分支 ${o.drop} 的索引`);
        await dropWorktreeSpace(app, s.id);
        return void console.log(`已删除分支 ${o.drop} 的索引`);
      }
      const indexed = new Set((await branchIndexes(app, sp)).map((s) => s.settings.branch));
      console.log(`默认基线：${defaultBaseRef(root) ?? "（无）"}`);
      for (const b of listBranches(root, 80)) console.log(`${indexed.has(b.name) ? "●" : " "} ${b.name.padEnd(40)} ${b.commit.slice(0, 8)}  ${b.at.slice(0, 10)}  ${b.subject.slice(0, 60)}`);
      if (indexed.size) console.log(`\n● 已建检索索引：omem search --space ${sp} --branch <分支> <问题>`);
    });
}

export function runCommand(program: Command, open: () => App | Promise<App>) {
  program
    .command("run <runId>")
    .description("查看一次运行")
    .option("--cancel-login-wait", "撤销这次已停止运行的凭据续跑，不影响同账号的其他会话")
    .action(async (id, o) => {
      const app = await open();
      try {
        const r = await getRun(app, id);
        if (!o.cancelLoginWait) return console.log(JSON.stringify(r, null, 2));
        if (r.status === "running" || r.status === "queued") throw new Error("先停止运行，再撤销登录等待。");
        const { cancelCredentialWaits } = await import("../../kernel/agent/credentials/credential-wait.ts");
        console.log(JSON.stringify({ run: id, status: r.status, removed: await cancelCredentialWaits(app, id) }));
      } finally { app.db.close(); }
    });
}
