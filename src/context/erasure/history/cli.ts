import { seqEvery, seqMap } from "../../../core/seq.ts";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { Command } from "commander";
import type { App } from "../../../core/app.ts";
import { manageService } from "../../../core/service.ts";
import { findSpace } from "../../../core/spaces.ts";
import { localStamp, now } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { stagedHistory, type StagedHistory } from "../../../kernel/peers/library-history.ts";
import { findPeer, listPeers } from "../../../kernel/peers/peers.ts";
import { cleanupFetched, fetchPeer, fetchRemote, type Fetched } from "../../../kernel/peers/pull.ts";
import { carryOut, noteCleaned, notReady, restore, underway, type Step } from "./carry-out.ts";
import { listCopies } from "./copies.ts";
import { findErased, pageName, stillOpen, type Found, type Plan } from "./find.ts";
import { devicesBehind, planSwitch, unasked } from "./others.ts";

/**
 * `omem erase-history` (docs/v2/context/capture-privacy.md 14): only ever a command the owner types at this machine, never
 * the service, a schedule or a page. It lists; with `--apply` it does it, after the person has seen the list and typed how
 * many commits get rewritten, at a terminal.
 */
type Open = (home?: string) => App | Promise<App>;
const stamp = (app: App, t: string | number) => localStamp(t, app.config.timezone);
const short = (id: string) => id.slice(0, 10);
const removal = (path: string) => (process.platform === "win32" ? `Remove-Item -Recurse -Force -LiteralPath '${path.replaceAll("'", "''")}'` : `rm -rf '${path.replaceAll("'", "'\\''")}'`);

/** The list the person looks through. Whose space is not theirs to read, they see how much there is and not what it is called. */
export async function describePlan(app: App, plan: Plan, every = false): Promise<string[]> {
  const { userId } = await hostAccount(app), h = plan.history, out: string[] = [], day = (id: string) => `${short(id)}（${stamp(app, h.commits[h.at.get(id)!].at)}）`;
  const row = (f: Found) => {
    const shown = every ? f.introduced : f.introduced.slice(0, 3), more = f.introduced.length - shown.length;
    return `    ${pageName(f.path)}：${f.versions} 个旧版本，在 ${f.commits} 个提交里；写下它们的是 ${shown.map(day).join("、")}${more ? ` 等 ${f.introduced.length} 个` : ""}`;
  };
  for (const d of plan.deletions) {
    const found = plan.found.filter((f) => f.deletion === d.id), left = plan.left.filter((l) => l.deletion === d.id);
    if (!found.length && !left.length) continue;
    out.push(`删除 ${d.id}（${stamp(app, d.erasedAt)} 擦掉的）`);
    for (const space of new Set(found.map((f) => f.spaceId))) {
      const of = found.filter((f) => f.spaceId === space), name = (await findSpace(app, space))?.name ?? space;
      if (await can(app, userId, "space.read", space)) out.push(`  ${name}`, ...of.map(row));
      else out.push(`  ${name}：${of.length} 个文件的旧版本（别人的个人空间，不列名字）`);
    }
    const team = left.filter((l) => l.why === "team"), standing = left.filter((l) => l.why === "now");
    if (team.length) out.push(`  不动：团队空间里还有 ${team.length} 个文件（${[...new Set(await seqMap(team, async (l) => (await findSpace(app, l.spaceId))?.name ?? l.spaceId))].join("、")}）。那里的历史是大家的，别的成员还要看，这条命令只清个人空间`);
    if (standing.length) out.push(`  不动：${standing.length} 个文件现在还写着这些内容${await seqEvery(standing, (l) => can(app, userId, "space.read", l.spaceId)) ? `（${standing.map((l) => pageName(l.path)).join("、")}）` : ""}。要清先改掉现在的，再来`);
  }
  const own = [...plan.touched].filter((i) => !plan.known.has(h.commits[i].id)), dropped = own.filter((i) => plan.drop.has(i)).length;
  if (plan.known.size) out.push(`换成对方清理过的历史：${plan.known.size} 个提交用对方改写好的，另外 ${own.length} 个是这台自己的，接在后面重写一遍，内容留着`);
  else if (own.length) out.push(`一共要改写 ${own.length} 个提交，从 ${day(h.commits[Math.min(...own)].id)} 起；历史里共 ${h.commits.length} 个，更早的不动`);
  if (own.length) out.push(`  其中 ${dropped} 个去掉上面的文件，${own.filter((i) => plan.messages.has(i)).length} 个改掉提交说明里的原话，其余的只是换编号`);
  return out;
}

const SAID: Partial<Record<Step, string>> = {
  copying: "正在备份整个知识库…", copied: "备份好了，逐个文件比对过。正在旁边写新的历史，写完逐个提交核对（知识库还没动）…", written: "新的历史核对过了。正在换上去，不要中断…",
  moved: "换好了，正在清掉旧的…", cleared: "再核对一遍…",
};

async function serving(app: App, running: (app: App) => Promise<string | null>) {
  return !!await running(app) || !["stopped", "errored"].includes((await manageService(app.home, "status")).state);
}
function atTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("要改动的话，由本人在这台机器的终端里运行：看过清单、亲手确认以后才做。");
}

export function eraseHistoryCommand(program: Command, open: Open, running: (app: App) => Promise<string | null>) {
  program
    .command("erase-history")
    .description("把已经擦掉的内容从知识库的 Git 历史里也清掉。默认只列出还有哪些，不改任何东西；--apply 才改，要几台设备都同步过、停掉服务，并在终端里确认")
    .option("--dry-run", "只列出来（默认就是这样）")
    .option("--apply", "列出来以后真的改写：先备份整个知识库，改完逐个提交核对，不对就退回备份")
    .option("--all", "列出每一个旧版本是哪个提交写的")
    .option("--from <device>", "换成另一台设备清理过的历史，这台自己没同步的改动带过去（同样默认只列出来）")
    .option("--remote-home <dir>", "--from 是 SSH 主机时，那台的数据目录", "~/.omem")
    .option("--to <dir>", "换哪个数据目录（默认当前的；给别的设备做的备份目录用）")
    .option("--restore [backup]", "退回清理之前：用清理时留下的备份")
    .option("--copies", "列出哪些整库的旧副本里还有擦掉的内容，和删除它们的命令")
    .action(async (o: { dryRun?: boolean; apply?: boolean; all?: boolean; from?: string; remoteHome: string; to?: string; restore?: string | true; copies?: boolean }) => {
      if (o.dryRun && (o.apply || o.restore)) throw new Error("--dry-run 只列出来，不能和 --apply、--restore 一起用");
      const local = await open(), app = o.to ? await open(resolve(o.to)) : local;
      let fetched: Fetched | undefined, history: StagedHistory | undefined;
      try {
        if (o.copies) return await showCopies(app);
        if (o.restore) return await undoIt(app, o.restore, running);
        if (o.apply) atTerminal();
        // A device that only dials in here, or is pulled from over that, is reached through the service: asked and fetched from first, stopped after.
        const up = !!o.apply && await serving(app, running);
        const before = underway(app)?.touching ? notReady(app) : [];
        if (before.length) throw new Error(before.join("\n"));
        if (o.from) {
          const opts = { destination: app.home, selection: { parts: ["library" as const], strip: true, since: now() }, log: (s: string) => console.error(s) };
          fetched = findPeer(local, o.from) ? await fetchPeer(local, o.from, opts) : await fetchRemote(local, o.from, o.remoteHome, opts);
          history = await stagedHistory(fetched.database!, app.libraryDir);
        }
        const look = async () => {
          const plan = history ? await planSwitch(app, history) : await findErased(app, app.libraryDir), said = await describePlan(app, plan, o.all);
          console.log(said.length ? said.join("\n") : "知识库的历史里没有擦掉的内容。");
          return plan;
        };
        let plan = await look();
        const open_ = await stillOpen(app);
        if (open_) console.log(`另外有 ${open_} 次删除还能反悔，不在上面：等它们擦掉以后要再清一次，不急的话可以到时候一起。`);
        if (!plan.touched.size && !o.apply) return;
        const problems = [...(up ? [] : notReady(app, plan)), ...(fetched ? [] : await devicesBehind(app, plan))];
        if (problems.length) console.log(`\n真的改写之前还差：\n${problems.map((p) => `- ${p}`).join("\n")}`);
        const ssh = fetched ? [] : await unasked(app);
        if (ssh.length) console.log(`\n从 ${ssh.join("、")} 用 SSH 拉取过，没有配对，问不到它们：自己确认都同步过、都是新版本。`);
        if (!o.apply) { console.log("\n以上只是列出来，什么都没有改。真的改写加上 --apply。"); return; }
        if (problems.length) { process.exitCode = 1; return; }
        const { input } = await import("@inquirer/prompts");
        if (up) {
          await input({ message: "接下来不能有别的程序写知识库。另开一个终端运行 omem service stop（或停掉 omem serve），停好了回来按回车" });
          if (await serving(app, running)) throw new Error(`${app.home} 的服务还在运行，没有改。`);
          console.log("\n服务停了，再看一遍：");
          plan = await look();
          const left = notReady(app, plan);
          if (left.length) throw new Error(left.join("\n"));
        }
        if (!plan.touched.size) return await noteCleaned(app, plan, { backup: "", rewritten: 0, id: "", remaining: new Set() }, now());
        const typed = await input({ message: `会先备份整个知识库。确认的话，输入要改写的提交数 ${plan.touched.size}（别的输入都不做）` });
        if (typed.trim() !== String(plan.touched.size)) return console.log("没有改。");
        const theirs = history && { rewritings: history.list, install: history.install };
        const done = await carryOut(app, plan, { theirs, on: (s) => { if (SAID[s]) console.error(SAID[s]); } });
        console.log(finished(app, plan, done, o.from));
      } finally {
        if (fetched) cleanupFetched(fetched);
        app.db.close();
        if (local !== app) local.db.close();
      }
    });
}

function finished(app: App, plan: Plan, done: Awaited<ReturnType<typeof carryOut>>, from?: string): string {
  const others = from ? [] : listPeers(app).map((p) => p.id), copies = app.config.backups;
  return [
    `清理好了：改写了 ${done.rewritten} 个提交，现在的文件一个字没动，擦掉的内容在知识库的 Git 里查不到了${plan.left.length ? "（上面写着不动的除外）" : ""}。历史代号 ${done.id}。`,
    ...(done.remaining.size ? [`对方的历史里还有 ${done.remaining.size} 次删除的内容，那边还没清：启动服务前再运行一次 omem erase-history 看看。`] : []),
    `备份在 ${done.backup}，里面还有擦掉的内容。用几天没问题就删掉：\n  ${removal(done.backup)}\n想退回去：omem erase-history --restore "${done.backup}"`,
    ...(from ? [`现在可以启动服务，再运行一次 omem peer pull ${from}，两边就接上了。`] : []),
    ...(others.length ? [`${others.join("、")} 还是旧的历史，换过来之前和这台的知识库不会合并。在每一台上：从这台拉取一次（知识库会说没有合并），停掉服务，运行 omem erase-history --from <这台> --apply。`] : []),
    ...copies.map((b) => `备份目录 ${b.to} 等 ${b.peer} 换过来以后也要换：omem erase-history --from ${b.peer} --to "${b.to}" --apply`),
  ].join("\n");
}

async function undoIt(app: App, which: string | true, running: (app: App) => Promise<string | null>) {
  atTerminal();
  const backup = which === true ? underway(app)?.backup : resolve(which);
  if (!backup || !existsSync(backup)) throw new Error(`写上备份目录：在 ${dirname(app.home)} 里，名字以 ${basename(app.home)}.bak-history- 开头`);
  if (await serving(app, running)) throw new Error(`${app.home} 的服务正在运行：先 omem service stop，再退回去。`);
  const { confirm } = await import("@inquirer/prompts");
  if (!await confirm({ message: `把知识库的历史换回 ${backup} 里的？擦掉的内容会回到历史里，之后写的内容留在文件里、还没提交`, default: false })) return;
  await restore(app, backup);
  console.log("退回去了：知识库的 Git 和备份里的一样。备份还在原处。");
}

async function showCopies(app: App) {
  const all = await listCopies(app), some = all.filter((c) => c.deletions?.length), none = all.filter((c) => c.deletions && !c.deletions.length);
  if (!all.length) return console.log("没有找到整库的旧副本（看了数据目录里面、旁边，和设置里写的备份目录）。");
  for (const c of some) {
    console.log(`${c.path}\n  ${stamp(app, c.at)} 的，里面还有 ${c.deletions!.length} 次删除的内容${c.history ? "，包括知识库的历史" : ""}`);
    if (!c.device) console.log(`  不要了就删掉：${removal(c.path)}`);
    else console.log(`  这是 ${c.device} 的备份，不用删：先 omem peer backup ${c.device} --now，它会照着删${c.history ? `；历史要等 ${c.device} 清理以后，运行 omem erase-history --from ${c.device} --to "${c.path}"` : ""}`);
  }
  for (const c of all) if (c.problem) console.log(`${c.path}\n  打不开，没看成：${c.problem}`);
  if (none.length) console.log(`另外 ${none.length} 份里没有擦掉的内容。`);
  console.log("只列出来，没有删任何东西。");
}
