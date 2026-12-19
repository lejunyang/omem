import { dbBackend, one } from "../../core/db.ts";
import { sqliteFreeBytes, sqliteCompact } from "../../kernel/db/sqlite-file.ts";
import { stopScheduler } from "../../kernel/runs/scheduler.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import type { App } from "../../core/app.ts";
import { boot } from "../../main.ts";
import type { CliRuntime } from "./runtime.ts";

export function webCommand(program: Command, open: () => App) {
  program.command("web").description("外部搜索提供方").command("test <provider>")
    .description("用已填写的密钥搜一次或读取正文，计入用量")
    .action(async (provider: string) => {
      const app = open();
      try { console.log(JSON.stringify(await (await import("../../adapters/web-search/service.ts")).testWebProvider(app, provider), null, 2)); }
      finally { app.db.close(); }
    });
}

export function serviceCommands(program: Command, { home, open, runningServer }: CliRuntime) {
  program
    .command("serve")
    .description("启动服务（网页、API、后台任务）")
    .option("-p, --port <port>", "端口", (v) => Number(v))
    .option("--host <host>", "监听地址")
    .option("--no-background", "只开网页和接口：不启动定时任务、渠道和采集（打开一份备份数据来看时用，配合 --home <目录>）")
    .action(async (o) => {
      const { app } = await boot(home(), { port: o.port, host: o.host, background: o.background });
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        stopScheduler(app);
        (await import("../../kernel/agent/run/runs.ts")).stopWorker();
        // Turns running under agent hosts are held for the omem that comes back (agents/hosted.ts); their
        // tool calls wait from now on, and the calls omem is answering get a few seconds to finish.
        const held = (await import("../../kernel/agent/host/hosted.ts")).detachHostsForShutdown();
        if (held) await (await import("../http/server.ts")).drainToolCalls(5_000);
        const { releaseBackgroundSessions } = await import("../../kernel/agent/session/background-sessions.ts");
        await releaseBackgroundSessions(undefined, true);
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

  program
    .command("db [action]")
    .description("数据库：不带参数看大小和向量改存紧凑格式的进度；vacuum 回收空闲页让文件变小（要先停服务；库多大就要多少空闲磁盘，十几 GB 的库要几分钟）")
    .action(async (action: string | undefined) => {
      const app = open();
      if (dbBackend(app.db) === "postgres") {
        app.db.close();
        throw new Error("omem db 看的是 SQLite 文件的大小和空闲页；当前数据库是 PostgreSQL，用数据库自己的工具（VACUUM、pg_total_relation_size）。向量紧凑格式的进度在 设置 → 占用");
      }
      const file = join(app.home, "omem.db");
      const gb = () => `${(statSync(file).size / 1e9).toFixed(2)} GB`;
      const kv = (k: string) => (one(app.db, "select value from kv where key = ?", k) as { value: string } | undefined)?.value;
      const packed = kv("vector_packed") === "1";
      const last = Number((one(app.db, "select coalesce(max(id), 0) n from chunks") as { n: number }).n);
      const progress = packed ? "已全部是紧凑格式" : last ? `改存紧凑格式进行到 ${Math.min(100, Math.round((Number(kv("vector_pack_cursor") ?? 0) / last) * 100))}%（服务运行时在后台进行）` : "还没有向量";
      if (!action || action === "status") {
        const free = sqliteFreeBytes(app.db);
        console.log(`${file}：${gb()}，其中空闲页 ${(free / 1e9).toFixed(2)} GB（vacuum 后归还磁盘）\n向量：${progress}`);
        return;
      }
      if (action !== "vacuum") throw new Error("用法：omem db [status | vacuum]");
      if (await runningServer(app)) throw new Error(`${app.home} 的服务正在运行；先 omem service stop（vacuum 期间别的连接写不进去）。`);
      if (!packed && last) console.error(`注意：向量${progress}，现在 vacuum 回收不到那部分；等它做完再来一次更划算。`);
      const before = gb();
      console.error("正在整理数据库，请不要中断…");
      sqliteCompact(app.db);
      console.log(`完成：${before} → ${gb()}`);
    });

  program
    .command("service [action]")
    .description("后台常驻服务（自带 PM2，崩溃自动重启、日志轮换）：start | stop | restart | status | logs | enable | disable（开机自启）")
    .option("-n, --lines <n>", "logs：显示最近多少行", (v) => Number(v), 80)
    .action(async (action: string | undefined, o) => {
      const { manageService, formatService } = await import("../../core/service.ts");
      const a = action ?? "status";
      if (a === "logs") {
        const s = await manageService(home(), "status");
        for (const f of s.logs) {
          if (!existsSync(f)) continue;
          console.log(`\x1b[2m==> ${f}\x1b[0m`);
          console.log(readFileSync(f, "utf8").split("\n").slice(-o.lines).join("\n"));
        }
        return;
      }
      if (a === "enable" || a === "disable") {
        const auto = await import("../../kernel/base/autostart.ts");
        if (a === "disable") {
          const r = auto.disableAutostart(home());
          console.log(r.removed.length ? `已取消开机自启（删除 ${r.removed.join("、")}）。服务本身没有停，需要的话 omem service stop。` : "没有设置过开机自启。");
          return;
        }
        const { entry } = await import("../../core/service.ts");
        const r = auto.enableAutostart(home(), process.execPath, entry());
        console.log(`已设置开机自启：${r.where}\n登录（Linux 开了 linger 时是开机）后会运行 omem service start；PATH 用的是现在这个终端的，之后装了新的 Agent 或换了 Node 版本，再运行一次 omem service enable。`);
        for (const n of r.notes) console.log(`注意：${n}`);
        const s = await manageService(home(), "start");
        console.log(formatService(s));
        return;
      }
      if (!["start", "stop", "restart", "status"].includes(a)) throw new Error("用法：omem service start | stop | restart | status | logs | enable | disable");
      const s = await manageService(home(), a as "start");
      console.log(formatService(s));
      if (a === "status") {
        try { for (const l of (await import("../../kernel/base/diagnostics/health.ts")).healthLines(open())) console.log(l); }
        catch (e) { console.log(`服务状态：没拿到（${(e as Error).message}）`); }
      }
      if ((a === "start" || a === "restart") && !s.healthy && !s.starting) process.exitCode = 1;
    });
}

export function cloudToolsCommand(program: Command, { open, runningServer }: CliRuntime) {
  program.command("cloud-tools").command("probe <backend>").description("探测云端后端能否读取公网 HTTPS 回执")
    .action(async (backend: string) => {
      const app = open();
      const base = await runningServer(app);
      if (!base) throw new Error("请先启动本机 omem 服务");
      const { issueProbeTicket } = await import("../../kernel/identity/login/cloud-probe-ticket.ts");
      const token = app.config.token || issueProbeTicket(app);
      const res = await fetch(base + "/api/cloud-tools/probe", { method: "POST", redirect: "error", headers: {
        "content-type": "application/json", authorization: "Bearer " + token,
      }, body: JSON.stringify({ backend }) });
      if (!res.ok) throw new Error(await res.text());
      console.log(JSON.stringify(await res.json(), null, 2));
    });
}
