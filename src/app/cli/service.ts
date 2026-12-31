import { dbBackend, dbTurn, stopDbThreads, dbEvent, one } from "../../core/db.ts";
import { sqliteFreeBytes, sqliteCompact } from "../../kernel/db/sqlite-file.ts";
import { relayOnly } from "../../kernel/base/node-mode.ts";
import { stopScheduler } from "../../kernel/runs/scheduler.ts";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Command, InvalidArgumentError } from "commander";
import { tail } from "../../kernel/peers/maintenance.ts";
import type { App } from "../../core/app.ts";
import { boot } from "../../main.ts";
import type { CliRuntime } from "./runtime.ts";
import { inBackground } from "../../kernel/db/busy.ts";

export function webCommand(program: Command, open: () => App | Promise<App>) {
  program.command("web").description("外部搜索提供方").command("test <provider>")
    .description("用已填写的密钥搜一次或读取正文，计入用量")
    .action(async (provider: string) => {
      const app = await open();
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
      const bootAt = Date.now();
      const { app, server } = await boot(home(), { port: o.port, host: o.host, background: o.background, threads: true });
      // A copy opened to look at (--no-background) is not the service: it neither counts nor tells.
      const restarts = await import("../../kernel/base/diagnostics/service-restarts.ts");
      const relay = relayOnly(app);
      if (!relay && o.background !== false) {
        inBackground("记录这次启动", () => restarts.noteServiceStarted(app, bootAt));
        restarts.keepServiceAlive(app);
      }
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        if (relay) {
          setTimeout(() => process.exit(0), 10_000).unref();
          await server.close();
          await dbTurn(() => app.db.close());
          process.exit(0);
        }
        try { await restarts.noteServiceStopping(app); } catch (e) { console.warn(`[omem] 没记下这次是正常停止：${(e as Error).message}`); }
        stopScheduler(app);
        (await import("../../kernel/agent/run/runs.ts")).stopWorker();
        // Turns running under agent hosts are held for the omem that comes back (agents/hosted.ts); their
        // tool calls wait from now on, and the calls omem is answering get a few seconds to finish.
        const held = (await import("../../kernel/agent/host/hosted.ts")).detachHostsForShutdown();
        if (held) await (await import("../http/server.ts")).drainToolCalls(5_000);
        const { releaseBackgroundSessions } = await import("../../kernel/agent/session/background-sessions.ts");
        await releaseBackgroundSessions(undefined, true);
        // Not between two writes that belong together: the stretch under way ends first (kernel/db/turn.ts), and what is on its way to the threads.
        setTimeout(() => process.exit(0), 10_000);
        await dbTurn(async () => { await stopDbThreads(app.db); process.exit(0); });
      };
      process.once("SIGINT", () => dbEvent(shutdown));
      process.once("SIGTERM", () => dbEvent(shutdown));
    });

  program
    .command("db [action]")
    .description("数据库：不带参数看大小和空闲页；vacuum 回收空闲页让文件变小（要先停服务；库多大就要多少空闲磁盘，十几 GB 的库要几分钟）")
    .action(async (action: string | undefined) => {
      const app = await open();
      const backend = dbBackend(app.db);
      if (backend !== "sqlite") {
        app.db.close();
        if (backend === "mysql") throw new Error("omem db 只支持 SQLite，当前数据库是 MySQL，表大小请查 information_schema.tables");
        throw new Error("omem db 看的是 SQLite 文件的大小和空闲页；当前数据库是 PostgreSQL，用数据库自己的工具（VACUUM、pg_total_relation_size）。");
      }
      const file = join(app.home, "omem.db");
      const gb = () => `${(statSync(file).size / 1e9).toFixed(2)} GB`;
      if (!action || action === "status") {
        const free = sqliteFreeBytes(app.db);
        console.log(`${file}：${gb()}，其中空闲页 ${(free / 1e9).toFixed(2)} GB（vacuum 后归还磁盘）`);
        return;
      }
      if (action !== "vacuum") throw new Error("用法：omem db [status | vacuum]");
      if (await runningServer(app)) throw new Error(`${app.home} 的服务正在运行；先 omem service stop（vacuum 期间别的连接写不进去）。`);
      const before = gb();
      console.error("正在整理数据库，请不要中断…");
      sqliteCompact(app.db);
      console.log(`完成：${before} → ${gb()}`);
    });

  program
    .command("service [action]")
    .description("后台常驻服务（自带 PM2，崩溃自动重启、日志轮换）：start | stop | restart | status | logs | enable | disable（开机自启）")
    .option("-n, --lines <n>", "logs 显示每个日志文件的最后几行", (v) => {
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n < 1) throw new InvalidArgumentError("行数须为正整数");
      return n;
    }, 80)
    .action(async (action: string | undefined, o) => {
      const { manageService, formatService, serviceLogs } = await import("../../core/service.ts");
      const a = action ?? "status";
      if (a === "logs") {
        const { out, err } = serviceLogs(home());
        for (const f of [out, err]) {
          if (!existsSync(f)) continue;
          console.log(`\x1b[2m==> ${f}\x1b[0m`);
          console.log(tail(f, o.lines, Infinity));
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
      const dir = home();
      const s = await manageService(dir, a as "start" | "stop" | "status" | "restart");
      console.log(formatService(s));
      if (a === "status" && !s.relay) {
        try {
          const { inspectConfig } = await import("../../core/config.ts");
          const { openDatabase } = await import("../../kernel/db/database.ts");
          const { healthLines } = await import("../../kernel/base/diagnostics/health.ts");
          const config = inspectConfig(dir);
          const db = await openDatabase(dir, config, "status");
          try {
            const active = await one<{ total: number; hosted: number }>(db, `select count(*) as total,
              count(case when exists(select 1 from agent_hosts h where h.run_id=r.id) then 1 end) as hosted
              from runs r where status='running'`);
            if (active) console.log(`当前有 ${active.total} 个任务在运行，其中 ${active.hosted} 个登记了托管进程。`);
            for (const l of await healthLines({ db, config })) console.log(l);
          } finally { db.close(); }
        } catch (e) { console.log(`服务状态：没拿到（${(e as Error).message}）`); }
      }
      if ((a === "start" || a === "restart") && !s.healthy && !s.starting) process.exitCode = 1;
    });
}

export function cloudToolsCommand(program: Command, { open, runningServer }: CliRuntime) {
  program.command("cloud-tools").command("probe <backend>").description("探测云端后端能否读取公网 HTTPS 回执")
    .action(async (backend: string) => {
      const app = await open();
      const base = await runningServer(app);
      if (!base) throw new Error("请先启动本机 omem 服务");
      const { issueProbeTicket } = await import("../../kernel/identity/login/cloud-probe-ticket.ts");
      const token = app.config.token || await issueProbeTicket(app);
      const res = await fetch(base + "/api/cloud-tools/probe", { method: "POST", redirect: "error", headers: {
        "content-type": "application/json", authorization: "Bearer " + token,
      }, body: JSON.stringify({ backend }) });
      if (!res.ok) throw new Error(await res.text());
      console.log(JSON.stringify(await res.json(), null, 2));
    });
}
