import { dbBackend, one, requireSqlite, run } from "./core/db.ts";
import { sqliteFreeBytes, sqliteCompact } from "./core/sqlite-file.ts";
import { missScoutCommand } from "./cli-miss-scout.ts";
import { localStamp, slugify, useProcessZone } from "./core/util.ts";
import { generateWiki } from "./wiki/generate.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command, Option } from "commander";
import "./agents/jobs.ts";
import { ask, scheduleIngest, scheduleSpaceSync, type PageBrief } from "./agents/jobs.ts";
import { createMcpServer } from "./agents/mcp-server.ts";
import { listAgentProfiles } from "./agents/runner.ts";
import { cancelRun, createRun, getRun, waitForAnswerRun, waitForRun, type Run } from "./agents/runs.ts";
import { callTool, contextToolNames, mcpTools, toolSchemas } from "./agents/tools.ts";
import { toolArgs } from "./agents/tool-cli.ts";
import { ROLE_TOOLS } from "./agents/tool-help.ts";
import { READ_ONLY_TOOLS } from "./agents/peer-agent.ts";
import { App, type AppEvent } from "./core/app.ts";
import { configPath, omemHome } from "./core/config.ts";
import { packageVersion } from "./core/version.ts";
import { createSpace, ensurePersonalSpace, findSpace, getSpace, kindLabel, listSpaces, relatedIds, relatedSpaces, relateSpaces, setSpaceParent, spaceForDir, unrelateSpaces, updateSpace } from "./core/spaces.ts";
import { initRepository } from "./core/repositories.ts";
import { listItems, upsertItem } from "./items/store.ts";
import { listMemories } from "./memory/store.ts";
import { decisionCommands } from "./cli-decision.ts";
import { modulesCommands } from "./app/cli-modules.ts";
import { asksBackfillCommand } from "./cli-asks.ts";
import { memoriesCommand } from "./cli-memories.ts";
import { clientName, remoteToolBackend, resolveRemote } from "./remote-client.ts";
import { addRemoteCommands, clientInfo, today } from "./remote-commands.ts";
import { boot } from "./main.ts";
import { search } from "./search/search.ts";
import { importDirectory, importFile, importText, importUrl, syncDirectorySpace } from "./sources/import.ts";
import { listPages, readPage, syncWiki } from "./wiki/store.ts";

const program = new Command();
program.name("omem").description("个人记忆与助理：理解材料、带依据地回答、跟进事项、交办 Agent。").version(packageVersion());
program.option("--home <dir>", "数据目录（默认 ~/.omem，或环境变量 OMEM_HOME）");

const home = () => (program.opts().home ? resolve(program.opts().home) : omemHome());
// Commands this one starts (a device's agent bridge, `omem peer acp`) use the same data directory.
program.hook("preAction", () => {
  if (program.opts().home) process.env.OMEM_HOME = home();
});
const open = () => {
  const app = App.open(home());
  useProcessZone(app.config.timezone);
  ensurePersonalSpace(app);
  return app;
};

// Standalone imports need the same trusted format registrations as the server.
let closeImportFormats: (() => void) | undefined;
program.hook("postAction", () => closeImportFormats?.());
async function loadImportFormats(app: App) {
  const { loadPlugins, forgetPlugin } = await import("./plugins/registry.ts");
  const plugins = await loadPlugins(app, undefined, manifest => manifest.permissions.sourceParser);
  closeImportFormats = () => {
    for (const plugin of plugins) if (plugin.source === "data") forgetPlugin(plugin.manifest.id);
  };
}

decisionCommands(program, open);
modulesCommands(program, open);
program.command("web").description("外部搜索提供方").command("test <provider>")
  .description("用已填写的密钥搜一次或读取正文，计入用量")
  .action(async (provider: string) => {
    const app = open();
    try { console.log(JSON.stringify(await (await import("./web/service.ts")).testWebProvider(app, provider), null, 2)); }
    finally { app.db.close(); }
  });

asksBackfillCommand(program.command("asks").description("页面和记忆的检索问法").command("backfill"), open, runJob);

/** Is an omem service already running on this library? Then let it run the job. */
async function runningServer(app: App) {
  try {
    const res = await fetch(`http://127.0.0.1:${app.config.port}/api/settings`, { signal: AbortSignal.timeout(800), headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {} });
    if (!res.ok) return null;
    const body = (await res.json()) as { home?: string };
    return body.home && resolve(body.home) === resolve(app.home) ? `http://127.0.0.1:${app.config.port}` : null;
  } catch {
    return null;
  }
}

function printEvent(ev: { type: string; data: { text?: string; title?: string; status?: string } }, stream: boolean, state: { last: string }) {
  if (stream && ev.type === "text-delta") process.stdout.write(ev.data.text ?? "");
  else if (ev.type === "tool" && ev.data.status !== "completed") process.stderr.write(`\x1b[2m· ${ev.data.title}\x1b[0m\n`);
  else if (ev.type === "status" && ev.data.text !== state.last) process.stderr.write(`\x1b[2m${(state.last = ev.data.text ?? "")}\x1b[0m\n`);
}

/**
 * Run jobs and stream the first one’s progress. Uses the running service when there is
 * one (it holds the agent tools); otherwise starts a temporary in-process one.
 */
function abortQuiet(booted: { server: { close(): unknown } } | null) {
  try {
    booted?.server.close();
  } catch {}
}

async function runJob(make: (app: App) => Run | Run[] | { runId: string | null; reply?: string | null } | Promise<Run[] | { runId: string | null; reply?: string | null }>, opts: { stream?: boolean; children?: boolean; answer?: boolean } = {}) {
  const local = open();
  const remote = await runningServer(local);
  const booted = remote ? null : await boot(home(), { port: 0, quiet: true, background: false });
  const app = booted?.app ?? local;
  const requested = await make(app);
  const created = Array.isArray(requested) ? requested[0] : requested;
  const remaining = Array.isArray(requested) ? requested.slice(1) : [];
  if ("reply" in created && created.reply) {
    console.log(created.reply);
    abortQuiet(booted);
    return { status: "done", output: { answer: created.reply } } as unknown as Run;
  }
  const runId = ("runId" in created ? created.runId : created.id)!;
  const state = { last: "" };
  const front = opts.answer && getRun(app, runId).kind === "front";
  const stream = opts.stream !== false && !front;
  let abortSse: AbortController | undefined;
  if (remote) {
    abortSse = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`${remote}/api/events?run=${runId}${app.config.token ? `&token=${app.config.token}` : ""}`, { signal: abortSse!.signal });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (line.startsWith("data: ")) {
              const e = JSON.parse(line.slice(6)) as AppEvent;
              if (e.type === "run-event") printEvent(e.event as never, stream, state);
            }
          }
        }
      } catch {}
    })();
  } else
    app.events.on("event", (e: AppEvent) => {
      if (e.type === "run-event" && e.runId === runId) printEvent(e.event as never, stream, state);
    });
  let awaiting = runId;
  const cancelRequested = () => {
    for (const id of new Set([runId, awaiting, ...remaining.map(r => r.id)])) {
      if (!["queued", "running"].includes(getRun(app, id).status)) continue;
      // Running jobs must be stopped by the service that owns their abort controllers.
      if (remote) void fetch(`${remote}/api/runs/${id}/cancel`, {
        method: "POST", headers: app.config.token ? { authorization: `Bearer ${app.config.token}` } : {},
      }).then(async res => {
        const out = await res.json() as { error?: string };
        if (!res.ok) throw new Error(out.error ?? res.statusText);
      }).catch(e => console.error(`取消运行 ${id} 失败：${(e as Error).message}`));
      else cancelRun(app, id);
    }
  };
  process.on("SIGINT", cancelRequested);
  const r = opts.answer ? await waitForAnswerRun(app, runId, id => { awaiting = id; }) : await waitForRun(app, runId);
  if (opts.answer && (front || r.id !== runId) && typeof r.output.answer === "string") process.stdout.write(r.output.answer);
  if (opts.children) {
    const { listRuns } = await import("./agents/runs.ts");
    for (const child of listRuns(app, { parentId: runId, limit: 200 }).reverse()) {
      process.stderr.write(`\x1b[2m等待：${child.title}\x1b[0m\n`);
      const c = await waitForRun(app, child.id);
      process.stderr.write(`${c.status === "done" ? "✓" : "✗"} ${c.title}${c.error ? "：" + c.error : ""}\n`);
    }
  }
  for (const next of remaining) {
    awaiting = next.id;
    const batch = await waitForRun(app, next.id);
    process.stderr.write(`${batch.status === "done" ? "✓" : "✗"} ${batch.title}${batch.error ? "：" + batch.error : ""}\n`);
  }
  process.off("SIGINT", cancelRequested);
  process.stdout.write("\n");
  if (r.status === "failed") console.error(`\n运行失败：${r.error}`);
  abortSse?.abort();
  await booted?.server.close();
  return r;
}

program
  .command("serve")
  .description("启动服务（网页、API、后台任务）")
  .option("-p, --port <port>", "端口", (v) => Number(v))
  .option("--host <host>", "监听地址")
  .option("--no-background", "只开网页和接口：不启动定时任务、渠道和采集（打开一份备份数据来看时用，配合 --home <目录>）")
  .action(async (o) => {
    await boot(home(), { port: o.port, host: o.host, background: o.background });
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      (await import("./agents/runs.ts")).stopWorker();
      // Turns running under agent hosts are held for the omem that comes back (agents/hosted.ts); their
      // tool calls wait from now on, and the calls omem is answering get a few seconds to finish.
      const held = (await import("./agents/hosted.ts")).detachHostsForShutdown();
      if (held) await (await import("./server/http.ts")).drainToolCalls(5_000);
      const { releaseBackgroundSessions } = await import("./agents/background-sessions.ts");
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
    const { manageService, formatService } = await import("./core/service.ts");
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
      const auto = await import("./core/autostart.ts");
      if (a === "disable") {
        const r = auto.disableAutostart(home());
        console.log(r.removed.length ? `已取消开机自启（删除 ${r.removed.join("、")}）。服务本身没有停，需要的话 omem service stop。` : "没有设置过开机自启。");
        return;
      }
      const { entry } = await import("./core/service.ts");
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
      try { for (const l of (await import("./core/health.ts")).healthLines(open())) console.log(l); }
      catch (e) { console.log(`服务状态：没拿到（${(e as Error).message}）`); }
    }
    if ((a === "start" || a === "restart") && !s.healthy && !s.starting) process.exitCode = 1;
  });

// ------------------------------------------------------------------- peers
const peer = program.command("peer").description("设备：其他运行 omem 的机器（配对、诊断、拉取数据、远程执行检查命令）");
peer
  .command("pull <host>")
  .description("拉取另一台机器的数据（设备走 HTTP，其他走 SSH）：数据库总会拉，知识库、附件、代码仓库、编码工作区可选；在终端里运行时逐项询问。默认合并，--overwrite 替换并备份")
  .option("--remote-home <dir>", "远端数据目录（SSH）", "~/.omem")
  .option("--only <parts>", "除数据库外拉哪些，逗号分隔：library（知识库）、files（附件，只拉缺的）、repos（代码仓库）、runs（编码工作区与运行产物）；给空字符串只拉数据库")
  .option("--to <dir>", "拉进哪个数据目录（默认当前数据目录；不存在会新建）")
  .option("-y, --yes", "不询问：没给 --only 时拉全部")
  .option("--overwrite", "替换本地业务数据、文件与托管仓库并备份（总是完整拉取）；本机配置、密钥、令牌和采集游标保留")
  .option("--dry-run", "只统计合并结果，不写入（附件只数缺多少）")
  .option("--full", "拉完整的数据库；默认从同一台机器再次拉取时，材料和运行事件只取上次成功之后变过的")
  .option("--prefer-remote", "知识库的页面两边都改过时用对方的版本，本机的另存为同名 .local.md（给别的设备做备份的目录用；默认保留本机的）")
  .action(async (host: string, o) => {
    if (o.overwrite && o.dryRun) throw new Error("--overwrite 不能与 --dry-run 同时使用；预览合并时只加 --dry-run。");
    if (o.overwrite && o.only !== undefined) throw new Error("--overwrite 总是完整拉取，不能和 --only 一起用。");
    const { fetchPeer, fetchRemote, mergeLibrary, overwriteLocal, cleanupFetched, parseParts, PULL_PARTS, PULL_PART_LABELS, PULL_SQLITE_ONLY } = await import("./core/pull.ts");
    const { readManifest: readPullManifest } = await import("./core/pull-repos.ts");
    const log = (s: string) => console.error(s);
    const local = open();
    const { findPeer, peerJson } = await import("./core/peers.ts");
    const isPeer = !!findPeer(local, host);
    let parts = parseParts(o.only);
    let to = o.to ? resolve(o.to) : local.home;
    if (process.stdin.isTTY && o.only === undefined && !o.yes && !o.overwrite) {
      const { checkbox, confirm, input } = await import("@inquirer/prompts");
      // The other side's last storage scan, when it has one: roughly how big each part is.
      const sizes: Record<string, number> = {};
      if (isPeer) {
        try {
          const st = await peerJson<{ report?: { dirs: { name: string; bytes: number }[] } }>(local, host, "/api/storage", undefined, 10_000);
          for (const d of st.report?.dirs ?? []) sizes[d.name] = d.bytes;
        } catch { /* an older device, or no scan yet */ }
      }
      const size = (n?: number) => (n ? `，对方约 ${n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`}` : "");
      console.error(`数据库（材料、记忆、事项、会话、运行记录…）总会拉取并合并${size(sizes["omem.db"])}；其中的搜索索引和代码大纲不传，在本机重建。`);
      parts = await checkbox({
        message: "另外拉哪些？",
        choices: PULL_PARTS.map((p) => ({ value: p, name: PULL_PART_LABELS[p] + size(sizes[p]), checked: p !== "runs" })),
      });
      to = resolve(await input({ message: "拉进哪个数据目录", default: local.home }));
      const what = ["数据库", ...parts.map((p) => PULL_PART_LABELS[p].replace(/（.*/, ""))].join("、");
      if (!(await confirm({ message: `从 ${host} 拉取 ${what} 到 ${to}${o.dryRun ? "（预览）" : ""}？`, default: true }))) return;
    }
    const target = resolve(to) === resolve(local.home) ? local : App.open(to);
    // Before fetching anything: only SQLite data directories can take a pull.
    requireSqlite(target.db, PULL_SQLITE_ONLY);
    if (target !== local) ensurePersonalSpace(target);
    const targetService = await runningServer(target);
    if (targetService) {
      if (o.overwrite) throw new Error(`${target.home} 的服务正在运行；先 omem service stop（或停掉 omem serve）再覆盖。`);
      log("这个数据目录的服务正在运行：合并完成后同步上报授权。");
    }
    // Since the last pull from this machine that got through (the other side's clock, an hour of slack):
    // the sources and run events unchanged since then are already here.
    const sinceKey = `pull_since:${host}`;
    const last = !o.overwrite && !o.full ? (one(target.db, "select value from kv where key = ?", sinceKey) as { value: string } | undefined)?.value : undefined;
    const since = last && !Number.isNaN(Date.parse(last)) ? new Date(Date.parse(last) - 3600_000).toISOString() : undefined;
    if (since) log(`上次从 ${host} 拉取成功是 ${new Date(last!).toLocaleString("zh-CN", { hour12: false })}：材料和运行事件只取那之后变过的（--full 拉完整的）。`);
    const fetchOpts = {
      selection: { parts: o.overwrite ? [...PULL_PARTS] : parts, strip: !o.overwrite, ...(since ? { since } : {}) },
      log,
      dryRun: o.dryRun,
      haveFile: (n: string) => existsSync(join(target.filesDir, n)),
    };
    // A paired peer is fetched over HTTP (also through another peer); anything else is an ssh host.
    const fetched = isPeer ? await fetchPeer(local, host, fetchOpts) : await fetchRemote(local, host, o.remoteHome, fetchOpts);
    try {
      if (o.overwrite) {
        target.db.close();
        const backup = overwriteLocal(target.home, fetched);
        console.log(`已用 ${host} 的数据替换 ${target.home}。原数据在 ${backup}；配置、密钥、令牌和采集游标保留。任务规则和定时任务已停用，请按需启用。`);
        return;
      }
      const r = mergeLibrary(target, fetched, { dryRun: o.dryRun, log, preferRemote: !!o.preferRemote });
      if (!o.dryRun && targetService) {
        const response = await fetch(`${targetService}/api/plugins/telemetry/reload`, {
          method: "POST", headers: target.config.token ? { authorization: `Bearer ${target.config.token}` } : {},
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`数据已合并，但服务未同步上报授权（HTTP ${response.status}）：重启服务后再继续使用内容上报。`);
      }
      const names: Record<string, string> = { spaces: "空间", sources: "材料", memories: "记忆", memory_folders: "记忆目录", items: "事项", item_events: "事项时间线", conversations: "会话", messages: "消息", runs: "运行", run_events: "运行事件", cards: "卡片", card_reviews: "复习记录", notifications: "通知", files: "材料文件" };
      for (const [k, v] of Object.entries(r))
        if (k !== "wiki" && "added" in v && (v.added || v.updated)) console.log(`${(names[k] ?? k).padEnd(8)} 新增 ${v.added}${v.updated ? `，更新 ${v.updated}` : ""}${v.kept ? `，保留本地 ${v.kept}` : ""}`);
      if (r.wiki?.conflicts.length) console.log(`知识库冲突 ${r.wiki.conflicts.length} 处：${o.preferRemote ? "用了对方的版本，本机的存为同名 .local.md" : "保留本地版本，远端版本存为同名 .remote.md"}：\n  ${r.wiki.conflicts.join("\n  ")}`);
      // What the next pull from here starts from: when this snapshot was taken, by the other side's clock.
      const taken = readPullManifest(fetched.dbDir)?.takenAt;
      if (!o.dryRun && taken) run(target.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", sinceKey, taken);
      console.log(o.dryRun ? "（预览，未写入）" : `合并完成（${target.home}）。新材料的向量会由服务在后台补齐。`);
    } finally {
      cleanupFetched(fetched);
    }
  });

peer
  .command("backup [device]")
  .description("自动备份一台设备的数据到本机的一个目录：每 20 分钟看一眼到期的备份，那台设备连得上（直连或经别的设备）就拉取并合并，连不上下次再看。不带参数列出备份和状态。备份目录是一个普通的数据目录，omem --home <目录> serve --no-background 可以打开来看。需要本机的 omem 服务在运行（omem service start / enable）")
  .option("--to <dir>", "备份到哪个数据目录（不能是本机自己的数据目录；不存在会新建）")
  .option("--every <hours>", "隔多少小时拉一次（默认 12）", (v) => Number(v))
  .option("--at <HH:mm>", "每天这个时间拉一次（代替 --every；到点连不上，之后连上了再补）")
  .option("--only <parts>", "除数据库外拉哪些：library、files、repos、runs，逗号分隔（默认 library,files,repos）")
  .option("--now", "现在就拉一次（设备连不上时只记下）")
  .option("--remove", "不再备份这台设备（备份目录里的数据留着）")
  .action(async (device: string | undefined, o) => {
    const { listBackups, setBackup, removeBackup, runBackup } = await import("./core/peer-backup.ts");
    const app = open();
    const show = () => {
      const list = listBackups(app);
      if (!list.length) return console.log("还没有设置备份。omem peer backup <设备> --to <目录>");
      for (const b of list)
        console.log(`${b.peer} → ${b.to}（${b.at ? `每天 ${b.at}` : `每 ${b.everyHours} 小时`}；数据库${b.parts.length ? `、${b.parts.join("、")}` : ""}）\n  ${b.okAt ? `上次成功 ${new Date(b.okAt).toLocaleString("zh-CN", { hour12: false })}：${b.summary}` : "还没有成功过"}${b.problem ? `\n  最近一次${b.away ? "没连上" : "出错"}（${b.triedAt ? new Date(b.triedAt).toLocaleString("zh-CN", { hour12: false }) : ""}）：${b.problem}` : ""}${b.paired ? "" : "\n  这台设备已不在配对列表里"}`);
    };
    if (!device) return show();
    if (o.remove) {
      removeBackup(app, device);
      return console.log(`不再备份 ${device}。`);
    }
    if (o.to) {
      const b = setBackup(app, { peer: device, to: o.to, everyHours: o.every, at: o.at, parts: o.only === undefined ? undefined : String(o.only).split(",").map((s) => s.trim()).filter(Boolean) });
      console.log(`已设置：${b.peer} → ${b.to}，${b.at ? `每天 ${b.at}` : `每 ${b.everyHours} 小时`}。本机服务运行时自动进行${(await (await import("./core/peers.ts")).serviceRunning(app)) ? "" : "；现在服务没在运行：omem service start（开机自启：omem service enable）"}。`);
    }
    if (o.now) {
      console.error(`正在看 ${device} 连不连得上并拉取…`);
      const r = await runBackup(app, device, { probeMs: 20_000 });
      console.log(r.ran && !r.problem ? `完成：${r.summary}` : r.away ? `没连上 ${device}：${r.problem}` : `没有成功：${r.problem ?? "另一次备份正在进行"}`);
      if (!r.ran || r.problem) process.exitCode = 1;
      return;
    }
    if (!o.to) show();
  });

peer
  .command("invite")
  .description("在本机生成配对码，交给另一台设备的 omem peer add（服务不必正在运行）")
  .option("--url <url>", "对方访问本机 omem 的地址（默认列出本机所有网卡地址，对方自动挑能连上的）")
  .option("--label <name>", "给这个配对起个名字（令牌标签）", "device")
  .action(async (o) => {
    const { invite, serviceRunning } = await import("./core/peers.ts");
    const app = open();
    const r = invite(app, { url: o.url, label: o.label });
    console.log(`本机：${r.id}\n地址：${r.urls.join("  ") || "（无）"}\n\n在另一台设备上运行：\n\n  omem peer add ${r.code}\n`);
    if (!o.url && !r.urls.length) console.log(`注意：配置里 host 是 ${app.config.host}，只有本机能访问。删掉这一项（默认监听所有网卡）或改成 "0.0.0.0" 后 omem service restart，再重新 invite。`);
    if (!(await serviceRunning(app))) console.log("注意：本机 omem 服务现在没在运行；配对码照样有效，对方 add 之前先 omem service start。");
    console.log(`撤销：omem user revoke owner peer:${o.label}`);
  });
peer
  .command("share <label>")
  .description("给另一台 omem 服务（别人的）一个配对码：只能检索或同步这里指定的空间，用它自己的服务账号")
  .requiredOption("--space <specs...>", "空间:模式[:内容]，如 project-a:query  handbook:sync:wiki,memory,doc（模式 query 或 sync；内容 wiki、memory、doc、chat、web、note、code、source）")
  .option("--url <url>", "对方访问本机 omem 的地址")
  .action(async (label: string, o) => {
    const { shareInvite } = await import("./core/federation.ts");
    const shares = (o.space as string[]).map((spec) => {
      const [space, mode = "query", kinds] = spec.split(":");
      if (mode !== "query" && mode !== "sync") throw new Error(`模式只能是 query 或 sync：${spec}`);
      return { space, mode: mode as "query" | "sync", kinds: kinds ? kinds.split(",") : undefined };
    });
    const r = shareInvite(open(), { label, shares, url: o.url });
    console.log(`服务账号：${r.userId}\n在对方的 omem 上运行：\n\n  omem peer add ${r.code}\n  omem peer subscribe <本机名> <空间> [--sync]\n\n撤销：设置 → 设备 → 对外共享`);
  });
peer
  .command("subscribe <peer> <space>")
  .description("关注另一台 omem 服务共享过来的空间：检索时能查到它；--sync 把它定时同步到本机的只读镜像空间")
  .option("--sync", "同步到本机（对方要允许同步）")
  .option("--local <space>", "本机镜像空间的 id（默认 <设备>-<空间>）")
  .action(async (peerId: string, space: string, o) => {
    const { subscribe } = await import("./core/federation.ts");
    const { ensureSyncSchedule } = await import("./core/federation-http.ts");
    const app = open();
    const s = await subscribe(app, { peer: peerId, remoteSpace: space, localSpace: o.local, mode: o.sync ? "sync" : "query" });
    if (s.mode === "sync") ensureSyncSchedule(app);
    console.log(`已关注 ${peerId} 的 ${s.remoteName}（${s.mode === "sync" ? "同步" : "只检索"}），本机空间 ${s.localSpace}${s.mode === "sync" ? "；omem peer sync 立即同步一次" : ""}`);
  });
peer
  .command("subscriptions")
  .description("列出关注的其他服务的空间")
  .action(async () => {
    const { listSubscriptions } = await import("./core/federation.ts");
    for (const s of listSubscriptions(open())) console.log(`${s.id}  ${s.peer}:${s.remoteSpace} → ${s.localSpace}  ${s.mode}  ${s.syncedAt ? `同步于 ${localStamp(s.syncedAt)}` : ""}${s.error ? `  出错：${s.error}` : ""}`);
  });
peer
  .command("sync [id]")
  .description("立即同步关注的空间（不给 id 就全部同步）")
  .action(async (id?: string) => {
    const { syncAll, syncSubscription } = await import("./core/federation.ts");
    const app = open();
    console.log(JSON.stringify(id ? await syncSubscription(app, id) : await syncAll(app), null, 2));
  });
peer
  .command("add <code>")
  .description("用配对码添加设备（重复 add 同一个设备会更新它）；--via 表示要经另一个设备转发才能访问")
  .option("--via <peer>", "经由哪个设备转发")
  .option("--url <url>", "覆盖配对码里的地址")
  .action(async (code: string, o) => {
    const { addPeer, peerJson } = await import("./core/peers.ts");
    const app = open();
    const p = await addPeer(app, code, { via: o.via, url: o.url });
    try {
      const d = await peerJson<{ node: string; version: string | null }>(app, p.id, "/api/diag", undefined, 20_000);
      console.log(`已添加设备 ${p.id}${p.via ? `（经 ${p.via}）` : `（${p.url}）`}，连接正常：${d.node} · ${d.version ?? "版本未知"}`);
    } catch (e) {
      console.log(`已添加设备 ${p.id}，但现在连不上：${(e as Error).message}\n对方上线后直接用即可，不用重新配对；地址变了用 omem peer url ${p.id} <新地址>。`);
    }
  });
peer
  .command("name [id]")
  .description("查看或设置本机在设备中的名字（默认是主机名）")
  .action(async (id?: string) => {
    const { nodeId } = await import("./core/peers.ts");
    const { saveConfig } = await import("./core/config.ts");
    const app = open();
    if (!id) return console.log(nodeId(app));
    const clean = id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!clean) throw new Error("名字只能用字母、数字和连字符");
    app.config.node = { ...app.config.node, id: clean };
    saveConfig(app.config, app.home);
    console.log(`本机名字：${clean}。服务在运行的话 omem service restart 后生效。`);
    console.log("已经和别的设备配对过的：它们那边还记着旧名字，照常可用；想统一就在本机重新 invite、对方重新 add（--via 的链路两端名字需一致）。");
  });
peer
  .command("open <id>")
  .description("在本机打开设备的网页（经本机转发，--via 的设备也行；浏览器不用令牌）")
  .option("-p, --port <port>", "本机端口（默认 4318 起找空闲的）", (v) => Number(v))
  .option("--no-browser", "只打印地址，不打开浏览器")
  .action(async (id: string, o) => {
    const { openPeerUi } = await import("./core/peers.ts");
    const app = open();
    let ui: Awaited<ReturnType<typeof openPeerUi>> | null = null;
    for (let p = o.port ?? 4318; !ui && p < (o.port ?? 4318) + 20; p++) ui = await openPeerUi(app, id, p).catch(() => null);
    if (!ui) throw new Error("找不到空闲端口，用 --port 指定");
    console.log(`${id} 的网页：${ui.url}\n（按 Ctrl+C 结束；请求经本机转发到 ${id}，只有本机能打开这个地址）`);
    if (o.browser) {
      const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", ui.url]] : process.platform === "darwin" ? ["open", [ui.url]] : ["xdg-open", [ui.url]];
      const { spawn } = await import("node:child_process");
      spawn(cmd[0] as string, cmd[1] as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    }
    await new Promise(() => {});
  });
peer
  .command("url <id> <url>")
  .description("设备换了地址、原来的都连不上时，指定新地址（不用重新配对）")
  .action(async (id: string, url: string) => {
    const { setPeerUrl } = await import("./core/peers.ts");
    console.log(`已更新：${setPeerUrl(open(), id, url).url}`);
  });
program
  .command("link")
  .description("从其他设备用浏览器打开本机网页的链接（带一个新令牌；本机打开不需要）")
  .option("--label <name>", "令牌标签", "web")
  .action(async (o) => {
    const { localUrls, serviceRunning } = await import("./core/peers.ts");
    const { createApiToken, OWNER } = await import("./core/users.ts");
    const app = open();
    const urls = localUrls(app);
    if (!urls.length) {
      console.log(`配置里 host 是 ${app.config.host}，只有本机能访问：直接打开 http://127.0.0.1:${app.config.port}。要从其他设备打开，删掉配置里的 host（默认监听所有网卡）后 omem service restart。`);
      return;
    }
    const t = createApiToken(app, OWNER, o.label);
    for (const u of urls) console.log(`${u}/?token=${t}`);
    console.log("\n任选一个对方能访问的地址；打开一次后令牌存在那个浏览器里，之后直接访问地址即可。");
    if (!(await serviceRunning(app))) console.log("注意：服务现在没在运行（omem service start）。");
  });
peer
  .command("list")
  .description("已添加的设备")
  .action(async () => {
    const { listPeers, nodeId } = await import("./core/peers.ts");
    const app = open();
    console.log(`本机：${nodeId(app)}`);
    for (const p of listPeers(app)) {
      const where = p.via ? `经 ${p.via}` : p.url || "只能等它反向连过来";
      const extra = [p.back ? "它会反向连过来" : "", p.serveBack ? "本机反向连它" : ""].filter(Boolean).join("，");
      console.log(`- ${p.id}  ${where}${!p.via && (p.urls?.length ?? 0) > 1 ? `（备用 ${p.urls!.length - 1} 个地址）` : ""}${extra ? `  [${extra}]` : ""}  （${p.addedAt.slice(0, 10)} 添加）`);
    }
  });
peer
  .command("back <id> [state]")
  .description("反向连接：本机主动连着这台设备，让它也能调用本机（它连不到本机时用，例如本机在 NAT 后面）；state 是 on / off，不写就看现状")
  .action(async (id: string, state?: string) => {
    const app = open();
    if (state && !/^(on|off)$/.test(state)) throw new Error("state 只能是 on 或 off");
    const base = await runningServer(app);
    type View = { peers: { id: string; serving: { state: string; since: string | null; error: string | null } | null; incoming: { online: boolean } | null }[] };
    let view: View;
    if (base) {
      const headers: Record<string, string> = { "content-type": "application/json", ...(app.config.token ? { authorization: `Bearer ${app.config.token}` } : {}) };
      const res = state
        ? await fetch(`${base}/api/peers/${encodeURIComponent(id)}/back`, { method: "POST", headers, body: JSON.stringify({ on: state === "on" }) })
        : await fetch(`${base}/api/peers`, { headers });
      const body = (await res.json()) as View & { error?: string };
      if (!res.ok) throw new Error(body.error ?? res.statusText);
      view = body;
    } else {
      const { setServeBack, backState } = await import("./core/peer-back.ts");
      if (state) setServeBack(app, id, state === "on");
      view = { peers: [{ id, ...backState(app, id) }] };
      if (state === "on") console.log("本机服务没有在运行：已记下，服务启动后开始连接。");
    }
    const p = view.peers.find((x) => x.id === id);
    if (!p) throw new Error(`没有名为 ${id} 的设备`);
    const label: Record<string, string> = { connected: "已连上", connecting: "正在连", waiting: "断开了，稍后重连", off: "还没开始（服务没运行）" };
    console.log(p.serving ? `本机反向连 ${id}：${label[p.serving.state] ?? p.serving.state}${p.serving.since ? `（${p.serving.since.slice(0, 16)} 起）` : ""}${p.serving.error ? `；上次出错：${p.serving.error}` : ""}` : `本机没有反向连 ${id}`);
    if (p.incoming) console.log(`${id} 反向连本机：${p.incoming.online ? "在线" : "没连着"}`);
  });
peer
  .command("remove <id>")
  .description("移除设备：先请对方撤销给本机的令牌（对方在线且支持时），本机用它的 Agent 的配置一并删除")
  .action(async (id: string) => {
    const { removePeer } = await import("./core/peers.ts");
    const r = await removePeer(open(), id);
    console.log(!r.removed ? `没有 ${id}` : r.revoked ? `已移除 ${id}，对方已撤销令牌` : `已移除 ${id}；对方没有确认撤销令牌，在那台机器上用 omem user tokens owner 查看、omem user revoke owner peer:<名字> 撤销`);
  });
peer
  .command("acp <id> <agent>")
  .description("用设备上的 ACP Agent（在 stdio 上说 ACP，供 Agent 配置的 peer 字段使用；工具留在本机）")
  .action(async (id: string, agent: string) => {
    const { runAcpBridge } = await import("./core/peer-acp.ts");
    await runAcpBridge(open(), id, agent).catch((e: Error) => {
      process.stderr.write(e.message + "\n");
      process.exit(1);
    });
  });
peer
  .command("commands [id]")
  .description("设备（或本机）能执行的检查命令")
  .action(async (id?: string) => {
    if (!id) {
      const { peerCommands } = await import("./core/peer-exec.ts");
      for (const [k, c] of Object.entries(peerCommands)) console.log(`${k.padEnd(16)} ${c.description}`);
      return;
    }
    const { peerJson } = await import("./core/peers.ts");
    const r = await peerJson<Record<string, string>>(open(), id, "/api/peer/commands");
    for (const [k, d] of Object.entries(r)) console.log(`${k.padEnd(16)} ${d}`);
  });
peer
  .command("call <id> <command> [args]")
  .description("在设备上执行一条检查命令；args 是 JSON，如 '{\"lines\":100}'。id 写 local 表示本机")
  .action(async (id: string, command: string, args?: string) => {
    const parsed = args ? JSON.parse(args) : {};
    const app = open();
    if (id === "local") {
      const { runPeerCommand } = await import("./core/peer-exec.ts");
      console.log(JSON.stringify(await runPeerCommand(app, command, parsed), null, 2));
      return;
    }
    const { peerJson } = await import("./core/peers.ts");
    const r = await peerJson<{ result: unknown }>(app, id, "/api/peer/exec", { command, args: parsed }, 15 * 60_000);
    const out = r.result as { text?: string };
    console.log(command === "logs" && typeof out?.text === "string" ? out.text : JSON.stringify(r.result, null, 2));
  });

program
  .command("diag [peer]")
  .description("健康状态：本机，或某个设备")
  .action(async (peerId?: string) => {
    const app = open();
    if (!peerId) {
      const { diag } = await import("./core/peer-exec.ts");
      console.log(JSON.stringify(await diag(app), null, 2));
      return;
    }
    const { peerJson } = await import("./core/peers.ts");
    console.log(JSON.stringify(await peerJson(app, peerId, "/api/diag"), null, 2));
  });

program.command("cloud-tools").command("probe <backend>").description("探测云端后端能否读取公网 HTTPS 回执")
  .action(async (backend: string) => {
    const app = open();
    const base = await runningServer(app);
    if (!base) throw new Error("请先启动本机 omem 服务");
    const { issueProbeTicket } = await import("./auth/cloud-probe-ticket.ts");
    const token = app.config.token || issueProbeTicket(app);
    const res = await fetch(base + "/api/cloud-tools/probe", { method: "POST", redirect: "error", headers: {
      "content-type": "application/json", authorization: "Bearer " + token,
    }, body: JSON.stringify({ backend }) });
    if (!res.ok) throw new Error(await res.text());
    console.log(JSON.stringify(await res.json(), null, 2));
  });

const doubao = program.command("doubao").description("豆包 OpenAPI 作为模型后端：检查哪个飞书应用有权限、以本人身份授权");
doubao
  .command("status")
  .description("各飞书应用的豆包权限与本机授权状态")
  .action(async () => {
    const app = open();
    const { doubaoStatus } = await import("./agents/doubao.ts");
    const s = await doubaoStatus(app.home, app.config);
    for (const a of s.apps) {
      const state = a.authorized ? "已授权，可用" : a.missing.length ? `缺权限：${a.missing.join("、")}` : "有权限，未授权（omem doubao auth）";
      console.log(`${a.authorized ? "✓" : "·"} ${a.name ?? a.appId}（${a.appId}）${state}${a.error ? `  ${a.error}` : ""}`);
      if (a.optional.length) console.log(`  还没开通的可选权限（选模型、项目、附件、会话列表要用）：${a.optional.join("、")}`);
      if (a.applyLink) console.log(`  在开发者后台一次申请（开通后发布新版本，再 omem doubao auth 重新授权）：${a.applyLink}`);
    }
    if (s.larkCliApp) console.log(`· lark-cli 的应用（${s.larkCliApp.appId}）：${s.larkCliApp.note}`);
    if (!s.apps.length) console.log("omem 还没有绑定带 App Secret 的飞书应用：omem setup → 渠道 → 飞书机器人");
  });
doubao
  .command("auth")
  .description("经飞书机器人应用拿本人的用户令牌，让豆包 OpenAPI 以本人身份跑（设备码：在飞书里打开链接确认）")
  .option("--app <appId>", "经哪个机器人应用授权（默认 omem 的主机器人；只影响本人自己的令牌）")
  .action(async (o) => {
    const app = open();
    const { authorizeDoubao, checkDoubaoApp, doubaoApps } = await import("./agents/doubao.ts");
    const apps = await doubaoApps(app.home, app.config);
    const target = o.app ? apps.find((a) => a.appId === o.app) : apps[0];
    if (!target) return console.log(o.app ? `omem 没有应用 ${o.app} 的 App Secret` : "omem 还没有绑定带 App Secret 的飞书应用：omem setup → 渠道 → 飞书机器人");
    const before = await checkDoubaoApp(app.home, target);
    if (before.missing.length) console.log(`提醒：应用 ${target.name ?? target.appId} 在开发者后台还没开通 ${before.missing.join("、")}，授权后也可能用不了`);
    else if (before.optional.length) console.log(`提醒：应用 ${target.name ?? target.appId} 还没开通 ${before.optional.join("、")}，选模型、项目或读会话列表会用不了`);
    if (before.applyLink) console.log(`在开发者后台一次申请：${before.applyLink}（开通并发布新版本后再授权）`);
    await authorizeDoubao(app.home, target, (url, code) => console.log(`在飞书里打开并确认（授权码 ${code}）：\n${url}`));
    const after = await checkDoubaoApp(app.home, target);
    console.log(after.authorized ? `✓ 已授权，豆包可用（后端 id：doubao）` : `授权已保存，但豆包接口还不能用：${after.error ?? "未知原因"}`);
  });
doubao
  .command("send-test")
  .description("经豆包以本人身份给自己发一条测试私聊，再读私聊核对（只给自己发；“有人找你”和 /ai 选“经豆包发送”前先试）")
  .action(async () => {
    const app = open();
    const { doubaoSelfTest } = await import("./channels/doubao-send.ts");
    const r = await doubaoSelfTest(app);
    console.log(`${r.ok ? "✓" : "✗"} ${r.line}`);
    if (r.raw) console.log(`豆包的回答：${r.raw}`);
    console.log(`豆包会话 ${r.sessionId ?? "（没有建起来）"}${r.sessionId ? "：已删除，或记进待清理（失败会稍后重试）" : ""}`);
    process.exitCode = r.ok ? 0 : 1;
  });

const lark = program.command("lark").description("飞书个人采集（只读）：文档");
lark
  .command("docs-refresh")
  .description("重新读取已保存的飞书文档：下载图片、画板、视频等素材，读内嵌表格，导入链接的文档")
  .option("--space <id>", "只处理这个空间")
  .option("--limit <n>", "最多处理几篇（最近更新的优先）")
  .action(async (o) => {
    const app = open();
    const { refreshLarkDocs } = await import("./channels/lark-docs.ts");
    const r = await refreshLarkDocs(app, { space: o.space, limit: o.limit ? Number(o.limit) : undefined, log: (s) => console.log(s) });
    console.log(`完成 ${r.done}/${r.total}，失败 ${r.failed}；有新内容或新导入 ${r.changed.reduce((n, c) => n + c.ids.length, 0)} 篇`);
    for (const c of r.changed) {
      const done = await runJob((a) => scheduleIngest(a, c.spaceId, c.ids, "飞书文档有新内容或新链接的文档") ?? { runId: "" }, { stream: false });
      console.log((done.output as { summary?: string }).summary ?? "");
    }
  });
lark
  .command("docs-dedupe")
  .description("合并同一篇飞书文档的 /docx/ 与 /wiki/ 两份材料：默认只列出，--apply 才合并（旧 id 保留为别名，引用照常可读）")
  .option("--space <id>", "只处理这个空间")
  .option("--apply", "真的合并")
  .action(async (o) => {
    const app = open();
    const { mergeDuplicateDocs } = await import("./sources/duplicates.ts");
    const r = mergeDuplicateDocs(app, { space: o.space, dryRun: !o.apply });
    if (r.dryRun) {
      console.log(`${r.pairs} 对重复${r.pairs ? "（加 --apply 合并）" : ""}`);
      for (const p of r.sample ?? []) console.log(`  ${p.docx.id} → ${p.wiki.id}《${p.wiki.title}》`);
    } else console.log(`合并了 ${r.merged}/${r.pairs} 对`);
  });
lark
  .command("docs-missing")
  .description("链接里读不到的飞书文档（多半是没有权限）")
  .option("--retry", "立即重试（包括次数用完已放弃的，不包括 --ignore 过的）")
  .option("--ignore <urls>", "不再重试：逗号分隔的链接，或 all")
  .option("--all", "连已放弃的也列出")
  .action(async (o) => {
    const app = open();
    const m = await import("./channels/lark-docs.ts");
    if (o.ignore) console.log(`不再重试 ${m.ignoreMissingDocs(app, o.ignore === "all" ? "all" : String(o.ignore).split(","))} 篇`);
    if (o.retry) {
      const r = await m.retryMissingDocs(app, { force: true });
      console.log(`重试 ${r.tried} 篇，读到 ${r.imported.length} 篇`);
      for (const d of r.imported) await runJob((a) => scheduleIngest(a, d.spaceId, [d.id], "原先读不到的飞书文档") ?? { runId: "" }, { stream: false });
    }
    for (const d of m.missingDocs(app, { all: o.all })) console.log(`${d.gaveUp ? "［已放弃］" : `［${d.tries} 次］`}${d.title || "（无标题）"}  ${d.url}  ${d.error}`);
  });
lark
  .command("docs-check")
  .description("检查飞书文档有没有更新：按上次修改后的天数（lark.capture.docRecheckDays）到期的才查，有修改的重新读并整理")
  .option("--force", "全部检查，不管是否到期")
  .action(async (o) => {
    const app = open();
    const { checkLarkDocs } = await import("./channels/lark-docs.ts");
    const r = await checkLarkDocs(app, { force: !!o.force, log: (s) => console.log(s) });
    console.log(`检查 ${r.checked} 篇，飞书里有修改 ${r.edited} 篇`);
    for (const c of r.changed) {
      const done = await runJob((a) => scheduleIngest(a, c.spaceId, c.ids, "飞书文档有更新") ?? { runId: "" }, { stream: false });
      console.log((done.output as { summary?: string }).summary ?? "");
    }
  });
/** Captured chats picked by id, or by name / kind with --all. */
async function pickChats(app: App, ids: string[], o: { all?: boolean; name?: string; kind?: string }) {
  const { capturedChats } = await import("./channels/lark-personal.ts");
  if (ids.length) return ids;
  if (!o.all && !o.name && !o.kind) throw new Error("给出会话 id，或用 --name / --kind / --all 选会话");
  return capturedChats(app)
    .filter((c) => c.policy !== "skip" && (!o.name || c.name.includes(o.name)) && (!o.kind || c.kind === o.kind))
    .map((c) => c.chatId);
}
lark
  .command("backfill [chatIds...]")
  .description("回溯飞书会话的历史消息：服务每次采集推进几页，按月存成历史材料（图片和附件随消息下载）")
  .option("--name <text>", "名字包含这段文字的会话")
  .option("--kind <kind>", "这类会话：group / p2p / topic / bot")
  .option("--all", "所有采集中的会话")
  .option("--days <n>", "往前多少天，0 表示全部", "0")
  .option("--ingest", "回溯完成后交给整理")
  .action(async (ids: string[], o) => {
    const app = open();
    const { requestBackfill } = await import("./channels/lark-personal.ts");
    const chats = await pickChats(app, ids, o);
    for (const id of chats) requestBackfill(app, id, Number(o.days), !!o.ingest);
    console.log(`已安排 ${chats.length} 个会话回溯${Number(o.days) ? `往前 ${o.days} 天` : "全部历史"}；服务在每次飞书采集时推进，进度看 omem peer call <机器> lark-captured 或网页材料页`);
  });
lark
  .command("fill-files [chatIds...]")
  .description("补拉已保存的飞书消息里缺的图片和附件（采集时没下载、下载失败或早期只记了 key 的）")
  .option("--name <text>", "名字包含这段文字的会话")
  .option("--kind <kind>", "这类会话：group / p2p / topic / bot")
  .option("--all", "所有会话")
  .action(async (ids: string[], o) => {
    const app = open();
    const { fillResources } = await import("./channels/lark-messages.ts");
    const chats = o.all && !o.name && !o.kind && !ids.length ? undefined : await pickChats(app, ids, o);
    let last = 0;
    const p = await fillResources(app, chats, (x) => {
      if (Date.now() - last > 5000) (last = Date.now()), console.log(`${x.done}/${x.total}，读到 ${x.fetched}，失败 ${x.failed}`);
    });
    console.log(`完成 ${p.done}/${p.total}：读到 ${p.fetched}，读不到 ${p.failed}`);
  });

lark
  .command("bot-permissions")
  .description("检查飞书机器人缺哪些权限（含 @ 人要用的 user_id、邮箱），给出一键申请的链接；--scan 扫码把权限、事件和卡片回调一起补齐")
  .option("--scan", "扫码确认，补齐全部权限、事件和卡片回调")
  .action(async (o) => {
    const app = open();
    const { checkLarkApp, larkAppSecret, larkScopeLink, LARK_BOT_ADDONS, registerLarkBot, saveLarkSecret } = await import("./channels/lark-setup.ts");
    const cfg = app.config.lark;
    const secret = larkAppSecret(app.home, cfg.appId, cfg.appSecretEnv);
    if (!cfg.appId || !secret) return console.error("还没有绑定飞书机器人：运行 omem setup → 渠道 → 飞书机器人");
    const check = await checkLarkApp(cfg.appId, secret);
    if (check.error) return console.error(check.error);
    const missing = check.scopesUnknown ? LARK_BOT_ADDONS.scopes.tenant : check.missingScopes;
    if (!missing.length && !o.scan) return console.log(`机器人「${check.botName ?? cfg.appId}」的权限已齐全`);
    if (check.scopesUnknown) console.log("读不到这个应用已开通的权限，下面列出全部需要的（已开通的在页面上会显示为已开通）。");
    else console.log(`缺少 ${missing.length} 项权限：${missing.join("、")}`);
    console.log(`\n在浏览器打开，申请开通（企业里可能需要管理员审批）：\n${larkScopeLink(cfg.appId, missing)}\n`);
    if (!o.scan) return console.log("也可以运行 omem lark bot-permissions --scan 扫码一次补齐（同时补事件和卡片回调）。");
    const { larkCliText } = await import("./channels/lark-cli.ts");
    const creds = await registerLarkBot({
      appId: cfg.appId,
      onQr: (url, expires) => {
        console.log(`用飞书扫码，或在浏览器打开（${Math.round(expires / 60)} 分钟内有效）：\n${url}`);
        const qr = larkCliText(["auth", "qrcode", url, "--ascii"]);
        if (qr) console.log(qr);
      },
    });
    saveLarkSecret(app.home, { ...creds, name: check.botName });
    const after = await checkLarkApp(creds.appId, creds.appSecret);
    console.log(after.missingScopes.length ? `仍缺：${after.missingScopes.join("、")}（可能在等管理员审批）` : "已补齐");
  });

lark
  .command("user-permissions")
  .description("检查 lark-cli 的本人登录缺哪些权限（读知识库、以本人身份写文档）；--grant 发起授权并打印链接")
  .option("--grant", "发起授权（链接也会发到飞书私聊），确认后自动完成登录")
  .action(async (o) => {
    const app = open();
    const { cliUser, missingUserScopes, requestUserScopes } = await import("./channels/lark-auth.ts");
    const user = await cliUser();
    const r = await missingUserScopes(["wiki-read", "doc-write"]);
    if (r.unknown) return console.error("读不到 lark-cli 的登录信息：先运行 lark-cli auth login");
    console.log(`lark-cli 登录：${user?.name ?? user?.openId ?? "未知"}`);
    if (!r.missing.length) return console.log("读知识库和写文档的权限都有");
    for (const m of r.missing) console.log(`缺：${m.label}（${m.anyOf.join(" 或 ")}）`);
    if (!o.grant) return console.log("\n运行 omem lark user-permissions --grant 发起授权。");
    const g = await requestUserScopes(app, r.missing.map((m) => m.anyOf[0]), "命令行：");
    console.log(`\n在飞书里打开链接确认：\n${g.url}\n（omem 服务在运行时会自动完成登录；这条命令退出后，也可以再运行一次检查）`);
  });

lark
  .command("wiki-crawl")
  .description("按目录树读取飞书知识库：不带参数列出进度；给链接开始；--continue / --stop 加爬取 id")
  .argument("[url]", "知识库页面链接（/wiki/…）")
  .option("--space <id>", "存进哪个空间", undefined)
  .option("--depth <n>", "往下读几层子页面")
  .option("--max <n>", "最多读多少篇")
  .option("--batch <n>", "每批读多少篇，读完一批暂停")
  .option("--continue <id>", "继续暂停的爬取")
  .option("--stop <id>", "停止爬取")
  .action(async (url, o) => {
    const app = open();
    const w = await import("./channels/lark-wiki.ts");
    const n = (v?: string) => (v ? Number(v) : undefined);
    const show = (c: ReturnType<typeof w.crawlSummary>) => console.log(`${c.id}  ${c.status.padEnd(7)} 读了 ${c.read}，待读 ${c.queued}，失败 ${c.failed}，没读 ${c.skipped}  《${c.rootTitle ?? c.root}》`);
    if (o.stop) return show(w.stopCrawl(app, o.stop));
    let id: string | undefined;
    if (o.continue) id = w.continueCrawl(app, o.continue, { batch: n(o.batch), background: false }).id;
    else if (url) id = (await w.startCrawl(app, { spaceId: o.space ?? app.config.lark.capture.space, url, depth: n(o.depth), maxDocs: n(o.max), batch: n(o.batch) ?? null, by: "cli" }, { background: false })).id;
    if (!id) {
      const list = w.listCrawls(app);
      return list.length ? list.forEach(show) : console.log("还没有知识库爬取");
    }
    // In the foreground: read this crawl (its batch, or all of it) and report.
    const c = await w.crawlLoop(app, id);
    show(w.crawlSummary(c));
  });

const kb = lark.command("kb").description("能看到的飞书知识库：发现、归入空间、每晚读一些（只读飞书）");
kb.command("list")
  .description("列出发现过的知识库：状态、建议的空间和理由、读的进度")
  .option("--status <status>", "new / proposed / later / mapped / ignored / gone / all")
  .action(async (o) => {
    const app = open();
    const k = await import("./channels/lark-knowledge.ts");
    const list = k.listKnowledgeBases(app, { status: o.status });
    if (!list.length) return console.log("还没有发现过知识库：运行 omem lark kb discover");
    for (const x of list) {
      const p = x.proposal;
      const where = x.status === "mapped" ? ` → ${x.targetSpace}（${k.PRIORITY_LABELS[x.priority]}${x.paused ? "，暂停" : ""}）` : p && x.status !== "ignored" ? `  建议：${p.action === "create" ? `新建 ${p.newSpace?.id}` : p.action === "map" ? `归入 ${p.space}` : p.action}（${p.reason}）` : "";
      console.log(`${x.id}  ${(x.goneAt ? "gone" : x.status).padEnd(8)} 《${x.name}》${where}  已读 ${x.progress.read}，已有 ${x.progress.known}`);
    }
  });
kb.command("discover")
  .description("立即发现：列出能看到的知识库，新出现的浅读一层目录，排队交给 kb-scout 提建议（要服务在运行才会执行）")
  .option("--walk <n>", "这次最多浅读几个知识库的目录", "100")
  .action(async (o) => {
    const app = open();
    const k = await import("./channels/lark-knowledge.ts");
    const r = await k.discoverKnowledgeBases(app, { walk: Number(o.walk) });
    console.log(`看到 ${r.found} 个知识库，新出现 ${r.added}，已看不到 ${r.gone}，浅读了 ${r.walked} 个的目录${r.scoutRunId ? `；已排队提建议（运行 ${r.scoutRunId}）` : ""}`);
    for (const e of r.errors) console.log(`  ${e}`);
  });
kb.command("read")
  .description("立即从已归入空间的知识库读一批（默认每晚的篇数）；读到的先存着，每晚按篇数交给整理，或用 digest 现在交")
  .option("--limit <n>", "读多少篇")
  .option("--kb <id>", "只读这一个知识库")
  .action(async (o) => {
    const app = open();
    const k = await import("./channels/lark-knowledge.ts");
    const r = await k.readKnowledgeDaily(app, { limit: o.limit ? Number(o.limit) : undefined, kb: o.kb });
    if (r.skipped) return console.log(r.skipped);
    for (const x of r.results) console.log(`《${x.name}》→ ${x.space}：读了 ${x.read}/${x.share}，已有 ${x.known}，不是文档 ${x.skipped}，失败 ${x.failed}${x.done ? "，读完了" : ""}${x.skippedBecause ? `，跳过：${x.skippedBecause}` : ""}${x.error ? `，出错：${x.error}` : ""}`);
    console.log(`共读 ${r.read} 篇`);
  });
kb.command("digest")
  .description("把读到、还没整理的文档现在交给整理（要服务在运行才会执行整理）")
  .option("--limit <n>", "交多少篇（默认全部）")
  .option("--kb <id>", "只交这一个知识库的")
  .action(async (o) => {
    const app = open();
    const k = await import("./channels/lark-knowledge.ts");
    const r = await k.digestPending(app, { limit: o.limit ? Number(o.limit) : undefined, kb: o.kb });
    console.log(`交给整理 ${r.handed} 篇${r.spaces.length ? `（${r.spaces.map((s) => `${s.space} ${s.handed}`).join("、")}）` : ""}，还有 ${r.left} 篇等着`);
  });
kb.command("failures <id>")
  .description("一个知识库没读到的页面和原因；--retry 把它们重新排到队列最前")
  .option("--retry", "重新排队，下一批读取时再试")
  .option("--limit <n>", "列出多少条", "30")
  .action(async (id, o) => {
    const app = open();
    const k = await import("./channels/lark-knowledge.ts");
    if (o.retry) {
      const r = await k.retryFailures(app, { kb: id });
      return console.log(`重新排队 ${r.requeued} 个页面`);
    }
    const r = k.listFailures(app, id, { limit: Number(o.limit) });
    console.log(`没读到 ${r.total} 个页面：${r.kinds.map((x) => `${x.label} ${x.count}`).join("；") || "无"}`);
    for (const x of r.rows) console.log(`  ${x.title || x.url}  ${k.FAILURE_LABELS[x.kind]}${x.tries > 1 ? `（试过 ${x.tries} 次）` : ""}${x.queued ? "，已重新排队" : ""}${x.error ? `  ${x.error.slice(0, 120)}` : ""}`);
  });
kb.command("map <id> <action>")
  .description("处理一个知识库：accept / map / create / ignore / later / reset / pause / resume / update")
  .option("--space <id>", "map：已有空间")
  .option("--new-id <id>", "create：新空间的 id")
  .option("--name <name>", "create：新空间的名称")
  .option("--kind <kind>", "create：project / topic / learning", "topic")
  .option("--description <text>", "create：这个空间放什么")
  .option("--priority <p>", "high / normal / low")
  .option("--level <l>", "focus / normal / reference")
  .option("--share <n>", "每晚固定读几篇（none 恢复按优先级分）")
  .action(async (id, action, o) => {
    const app = open();
    const k = await import("./channels/lark-knowledge.ts");
    const body: Record<string, unknown> = { action };
    if (o.space) body.space = o.space;
    if (o.newId) body.newSpace = { id: o.newId, name: o.name ?? o.newId, kind: o.kind, description: o.description ?? "" };
    if (o.priority) body.priority = o.priority;
    if (o.level) body.level = o.level;
    if (o.share !== undefined) body.dailyShare = o.share === "none" ? null : Number(o.share);
    const r = await k.kbAction(app, id, body);
    const x = "kb" in r ? r.kb : null;
    console.log(x ? `《${x.name}》：${k.STATUS_LABELS[x.status]}${x.targetSpace && x.status === "mapped" ? ` → ${x.targetSpace}` : ""}` : "已处理");
    if ("error" in r && r.error) console.log(`目录暂时没读到：${r.error}（每晚读取时会再试）`);
  });

const space = program.command("space").description("管理空间（领域隔离：个人 / 项目 / 代码仓库 / 学习 / 通用）");
space
  .command("list")
  .description("列出空间")
  .action(() => {
    const app = open();
    for (const s of listSpaces(app)) {
      const rel = relatedSpaces(app, s.id).filter((r) => !r.via).map((r) => r.space);
      console.log(`${s.id.padEnd(20)} ${kindLabel(s.kind).padEnd(6)} ${s.name}${s.parentId ? `  属于 ${s.parentId}` : ""}${s.rootPath ? `  ${s.rootPath}` : ""}${rel.length ? `  相关：${rel.join(", ")}` : ""}`);
    }
  });
space
  .command("relate <a> <b>")
  .description("关联两个空间：在其中一个里工作时会一起查另一个（--remove 取消）")
  .option("-n, --note <text>", "是什么关系，如“调用 b 的订单接口”")
  .option("--remove", "取消关联（之后 Agent 不会再自动加回）")
  .action((a, b, o) => {
    const app = open();
    if (o.remove) unrelateSpaces(app, a, b, "owner");
    else relateSpaces(app, a, b, { note: o.note, origin: "owner" });
    console.log(o.remove ? `已取消 ${a} 与 ${b} 的关联` : `已关联 ${a} 与 ${b}`);
  });
space
  .command("parent <repo> [business]")
  .description("把代码仓库挂到业务空间下（不给业务空间就是移出）：在业务空间里检索、交办、评审都包括它")
  .action((repo, business) => {
    const app = open();
    const s = setSpaceParent(app, repo, business ?? null);
    console.log(s.parentId ? `${repo} 已归到 ${s.parentId} 下` : `${repo} 已移出，现在是独立仓库`);
  });
space
  .command("add <name>")
  .description("新建空间；--path 关联代码仓库或目录，--parent 挂到业务空间下")
  .option("--id <id>", "空间 id（默认由名称生成）")
  .option("--path <dir>", "关联目录（代码仓库）")
  .option("--kind <kind>", "personal | project | repo | learning | topic（通用）")
  .option("-d, --description <text>", "说明")
  .option("--exclude <patterns...>", "不导入的路径（前缀或 glob，如 docs/archive '**/*.lock'）")
  .option("--parent <space>", "代码仓库所属的业务空间")
  .option("--init", "新建一个空的 Git 仓库（--path 给位置，不给就在数据目录的 repos/<id>）")
  .action(async (name, o) => {
    const app = open();
    let rootPath = o.path;
    if (o.init) {
      const id = slugify(o.id || name);
      if (findSpace(app, id)) throw new Error(`空间已存在：${id}`);
      rootPath = initRepository(app, o.path ? resolve(o.path) : id);
      console.log(`已新建仓库 ${rootPath}`);
    }
    const s = createSpace(app, { id: o.id, name, kind: o.init ? "repo" : o.kind, rootPath, description: o.description, parentId: o.parent });
    if (o.exclude?.length) updateSpace(app, s.id, { settings: { ...s.settings, exclude: o.exclude } });
    console.log(`已创建空间 ${s.id}`);
    if (s.rootPath) {
      await loadImportFormats(app);
      const r = await syncDirectorySpace(app, s.id);
      console.log(`已导入 ${r.created} 个文件（跳过 ${r.skipped.length}）`);
    }
  });
space
  .command("sync <id>")
  .description("同步空间关联目录的最新内容")
  .option("--exclude <patterns...>", "设置不导入的路径（替换原有设置；已导入的会被移除）")
  .action(async (id, o) => {
    const app = open();
    await loadImportFormats(app);
    if (o.exclude) updateSpace(app, id, { settings: { ...getSpace(app, id).settings, exclude: o.exclude } });
    const { syncSubmodules } = await import("./agents/jobs.ts");
    const sub = await syncSubmodules(app, id, (t) => console.log(t));
    const r = await syncDirectorySpace(app, id);
    console.log(`新增 ${r.created}，更新 ${r.updated}，移除 ${r.removed}，未变 ${r.unchanged}${sub ? `；子模块 ${sub.ready}/${sub.total} 已检出` : ""}`);
  });

program
  .command("add <input>")
  .description("保存材料：文件、目录、网址（含飞书文档），或用 - 从标准输入读文本")
  .option("-s, --space <id>", "空间", "personal")
  .option("-t, --title <title>", "标题（文本）")
  .option("--no-ingest", "只保存，不让助理整理")
  .action(async (input, o) => {
    const app = open();
    if (input !== "-" && (existsSync(input) || /^https?:/.test(input))) await loadImportFormats(app);
    let ids: string[] = [];
    if (input === "-") {
      const text = readFileSync(0, "utf8");
      const r = importText(app, o.space, { title: o.title, text });
      ids = [r.id];
      console.log(`已保存 ${r.id}`);
    } else if (/^https?:\/\//.test(input)) {
      const r = await importUrl(app, o.space, input);
      ids = [...(r.status === "unchanged" ? [] : [r.id]), ...(r.related ?? [])];
      console.log(`${r.status} ${r.id}`);
      if (r.related?.length) console.log(`链接的文档：新增或更新 ${r.related.length} 篇`);
      for (const m of r.missing ?? []) console.log(`读不到：${m.title || m.url}（${m.error}）`);
    } else if (existsSync(input) && statSync(input).isDirectory()) {
      const r = await importDirectory(app, o.space, input);
      ids = r.sourceIds;
      console.log(`新增 ${r.created}，更新 ${r.updated}，未变 ${r.unchanged}，跳过 ${r.skipped.length}`);
    } else if (existsSync(input)) {
      const r = await importFile(app, o.space, input);
      if (!r) return console.error("没有能读这种格式的解析器");
      ids = r.status === "unchanged" ? [] : [r.id];
      console.log(`${r.status} ${r.id}`);
    } else {
      const r = importText(app, o.space, { title: o.title, text: input });
      ids = [r.id];
      console.log(`已保存 ${r.id}`);
    }
    if (o.ingest && ids.length) {
      const r = await runJob((a) => scheduleIngest(a, o.space, ids) ?? { runId: "" }, { stream: false });
      console.log((r.output as { summary?: string }).summary ?? "");
    }
  });

program
  .command("search <query...>")
  .description("检索材料、页面与记忆")
  .option("-s, --space <id>", "空间（默认全部）")
  .option("-n, --limit <n>", "数量", (v) => Number(v), 10)
  .option("-b, --branch <name>", "查代码仓库空间（--space）某个分支上的代码")
  .action(async (query: string[], o) => {
    const app = open();
    let spaces: string[] | undefined = o.space ? [o.space] : undefined;
    if (o.branch) {
      if (!o.space) throw new Error("--branch 要和 --space（代码仓库空间）一起用");
      const { indexBranch } = await import("./agents/worktree-index.ts");
      const idx = await indexBranch(app, o.space, o.branch);
      console.log(`\x1b[2m分支 ${idx.branch}（${idx.commit.slice(0, 8)}）相对 ${idx.baseRef} 改了 ${idx.files} 个文件、删了 ${idx.deleted} 个\x1b[0m\n`);
      spaces = [o.space, idx.space];
    }
    const hits = await search(app, query.join(" "), { spaces, limit: o.limit });
    for (const h of hits) {
      const where = h.type === "page" ? `[页面] ${h.spaceId}/${h.path}` : h.type === "memory" ? `[记忆] ${h.id}` : `[${h.sourceKind}] ${h.spaceId}:${h.uri}:${h.lineStart}`;
      console.log(`\x1b[1m${where}\x1b[0m ${h.path && h.type !== "page" ? h.path : ""} \x1b[2m${h.via.join("+")}\x1b[0m\n  ${h.snippet.replace(/\n/g, "\n  ").slice(0, 300)}\n`);
    }
  });

program
  .command("ask <question...>")
  .description("向助理提问或交代事情（会调查知识库、按需记录）")
  .option("-s, --space <id>", "空间", "personal")
  .option("-c, --conversation <id>", "延续对话")
  .action(async (question: string[], o) => {
    await runJob((app) => ask(app, { text: question.join(" "), spaceId: o.space, conversationId: o.conversation, channel: "cli" }), { answer: true });
  });

const plugin = program.command("plugin").description("插件：打成场景包、列出、安装（本地目录、npm 包或 GitHub tag，源码先确认再构建）、链接开发目录、更新、删除、启用和停用（docs/v2/plugins.md）");
plugin
  .command("list")
  .description("列出插件：来源、版本、是否启用、代码是否已信任")
  .action(async () => {
    const { loadPlugins, describePlugin } = await import("./plugins/registry.ts");
    for (const p of (await loadPlugins(open())).map(describePlugin))
      console.log(`${p.id.padEnd(14)} ${p.enabled ? "启用" : "停用"}  ${p.source === "builtin" ? "内置" : p.linked ? `开发中 ${p.dir}` : p.installed ? p.installed.source : "本地"}${p.version ? ` ${p.version}` : ""}  ${p.trust}
  ${p.name}：${p.description}`);
  });
plugin
  .command("failed-events <subscription>")
  .description("列出订阅最近 100 条失败事件，供重放")
  .action(async (subscriber) => {
    const { all } = await import("./core/db.ts");
    const rows = all(open().db, `select e.id,e.at,d.attempts,d.error from plugin_deliveries d join plugin_events e on e.seq=d.seq
      where d.subscriber=? and d.state='failed' order by d.seq desc limit 100`, subscriber);
    console.table(rows);
  });
plugin
  .command("replay <subscription> <event>")
  .description("重新投递保留期内已失败的插件事件")
  .action(async (subscription, event) => {
    const { replayPluginEvent } = await import("./plugins/event-store.ts");
    if (!replayPluginEvent(open(), subscription, event)) throw new Error("没有这条失败投递");
    console.log("已重新排队");
  });
plugin
  .command("pack")
  .description("把空间、档案、技能、规则、流程和 MCP 打成场景包；空间只带结构，不带内容。不导出 MCP 密钥值。扫描文本中的已存密钥和用户目录绝对路径，命中时拒绝写入；用户目录路径可用 --allow <file> 逐文件放行，已存密钥不能放行。带脚本或转发的规则不打包")
  .requiredOption("--id <id>", "插件 id")
  .requiredOption("--name <名字>", "场景包名称")
  .option("--description <说明>", "说明")
  .option("--agents <a,b>", "Agent 档案")
  .option("--skills <x,y>", "技能")
  .option("--rules <r1,r2>", "规则 id")
  .option("--flows <f1,f2>", "流程 id（流程页上的定义）")
  .option("--mcp <m1,m2>", "MCP 服务")
  .option("--space <id>", "空间 id，可重复；不含个人或代码仓库空间", (v: string, all: string[]) => [...all, v], [])
  .option("--out <dir>", "输出目录，默认 <数据目录>/plugins-out/<id>/；不能写入仓库或正在使用的 plugins/")
  .option("--allow <file>", "允许一个含用户目录路径的包内文件，可重复", (v: string, all: string[]) => [...all, v], [])
  .action(async (o) => {
    const { packPlugin } = await import("./plugins/pack.ts");
    const list = (s?: string) => s?.split(",").map((v) => v.trim()).filter(Boolean) ?? [];
    const { loadPlugins } = await import("./plugins/registry.ts");
    const app = open();
    await loadPlugins(app);
    const r = packPlugin(app, { ...o, spaces: o.space, agents: list(o.agents), skills: list(o.skills), rules: list(o.rules), flows: list(o.flows), mcp: list(o.mcp) });
    console.log(`已写入 ${r.dir}`);
    for (const warning of r.warnings) console.log(`提醒：${warning}`);
  });
plugin
  .command("install <source>")
  .description("安装插件：本地目录、npm:包名[@版本] 或 github:owner/repo#tag；不运行安装脚本，带代码的要在设置 → 插件里信任后才运行。包是源码（有 build 脚本、入口文件还没构建）时先列出要运行的命令，你确认后才装依赖并构建")
  .action(async (source: string) => {
    const { BuildNeeded, installPlugin } = await import("./plugins/install.ts");
    const app = open();
    let r;
    try {
      r = await installPlugin(app, source);
    } catch (e) {
      if (!(e instanceof BuildNeeded)) throw e;
      const { plan } = e;
      console.log(`${plan.id} 是源码，还没有构建（缺 ${plan.missing.join("、")}）。要在它解开的临时目录里运行：
${plan.commands.map((c) => `  ${c}`).join("\n")}
其中 npm run build 会运行包自己的脚本：
${Object.entries(plan.scripts).map(([k, v]) => `  ${k}: ${v}`).join("\n")}
依赖不运行安装脚本；输出记在 <数据目录>/logs/plugin-builds/${plan.id}.log，最多 10 分钟。`);
      if (!process.stdin.isTTY) throw new Error("没有在终端里确认，不运行包里的任何脚本，也没有安装");
      const { confirm } = await import("@inquirer/prompts");
      if (!(await confirm({ message: "运行这些命令并安装？", default: false }))) return console.log("没有构建，也没有安装");
      r = await installPlugin(app, source, { build: plan.key });
    }
    console.log(`已${r.replaced ? "更新" : "安装"} ${r.id}${r.version ? ` ${r.version}` : ""} → ${r.dir}${r.buildLog ? `\n构建的输出：${r.buildLog}` : ""}
运行中的 omem 要重启才看得到；带代码的插件在 设置 → 插件 里看过权限、信任后才运行。`);
  });
plugin
  .command("link <dir>")
  .description("开发插件时用：链接这台机器上的插件目录，不复制，改了就重新加载；信任按目录记（之后改代码不用再确认），网页上标“开发中”；只在这台设备上，不随拉取同步")
  .action(async (dir: string) => {
    const { linkPlugin } = await import("./plugins/links.ts");
    const r = await linkPlugin(open(), dir);
    console.log(`${r.again ? "已经链接着" : r.replaced ? "改为链接" : "已链接"} ${r.id} → ${r.dir}
运行中的 omem 会自己加载它（没在运行就下次启动时）；带代码的在 设置 → 插件 里信任一次，之后改这个目录不用再确认。去掉：omem plugin unlink ${r.id}`);
  });
plugin
  .command("unlink <id>")
  .description("去掉 plugin link 的链接（目录本身不动）")
  .action(async (id: string) => {
    const { unlinkPlugin } = await import("./plugins/links.ts");
    console.log(unlinkPlugin(open(), id) ? `已去掉 ${id} 的链接；目录没有动，运行中的 omem 会马上卸下它` : `${id} 不是链接的插件`);
  });
plugin
  .command("remove <id>")
  .description("删除装进来的插件（自己放进数据目录的不删）；链接的插件只去掉链接")
  .action(async (id: string) => {
    const { removeInstalled } = await import("./plugins/install.ts");
    const { unlinkPlugin } = await import("./plugins/links.ts");
    const { setTrust } = await import("./plugins/trust.ts");
    const app = open();
    if (unlinkPlugin(app, id)) return console.log(`${id} 是链接的插件：已去掉链接，目录没有动`);
    removeInstalled(app, id);
    setTrust(app, id, null);
    console.log(`已删除 ${id}；运行中的 omem 重启后不再加载它`);
  });
for (const [name, on] of [["enable", true], ["disable", false]] as const)
  plugin
    .command(`${name} <id>`)
    .description(on ? "启用插件" : "停用插件：代码不加载，档案、页面和侧栏入口都不出现")
    .action(async (id: string) => {
      const { saveConfig } = await import("./core/config.ts");
      const app = open();
      const disabled = new Set(app.config.plugins.disabled);
      if (on) disabled.delete(id);
      else disabled.add(id);
      app.config.plugins = { ...app.config.plugins, disabled: [...disabled] };
      saveConfig(app.config, app.home);
      console.log(`已${on ? "启用" : "停用"} ${id}；运行中的 omem 重启后生效（设置 → 插件 里切换不用重启）`);
    });

const user = program.command("user").description("用户与身份（omem 默认只有主人；给同事开放时在这里登记）");
user
  .command("list")
  .description("列出用户、渠道身份和可访问的空间")
  .action(async () => {
    const { listUsers, identitiesOf, accessibleSpaces } = await import("./core/users.ts");
    const app = open();
    for (const u of listUsers(app))
      console.log(`${u.id.padEnd(14)} ${u.role.padEnd(7)} ${u.name}${u.disabledAt ? "（已停用）" : u.status === "pending" ? "（等待批准）" : ""}\n  身份：${identitiesOf(app, u.id).map((i) => `${i.channel}:${i.external_id}${i.kind === "alias" ? "（渠道）" : ""}`).join(", ") || "（配置中的主人身份）"}\n  空间：${accessibleSpaces(app, u.id)?.join(", ") ?? "全部"}`);
  });
user
  .command("approve <userId>")
  .description("批准用登录建好、正在等待的账号")
  .action(async (userId: string) => {
    const { approveUser } = await import("./auth/login.ts");
    const u = approveUser(open(), userId);
    console.log(`已批准 ${u.id}（${u.name}）`);
  });
user
  .command("invite")
  .description("生成邀请链接：用它登录的人直接建好账号（不用批准），只能用一次")
  .option("--space <ids...>", "加入并可读的空间")
  .option("--edit <ids...>", "加入并可写的空间")
  .option("--any", "允许用主要登录方以外的方式登录（企业外的人）")
  .option("--note <text>", "备注，对方登录时能看到")
  .option("--days <n>", "有效天数", "7")
  .action(async (o) => {
    const { createInvite } = await import("./auth/login.ts");
    const app = open();
    const base = app.config.webUrl?.trim().replace(/\/+$/, "");
    if (!base) throw new Error("先填网页地址：omem setup 或 设置 → 设备 → 网页地址");
    const spaces = [...(o.space ?? []).map((space: string) => ({ space, role: "reader" as const })), ...(o.edit ?? []).map((space: string) => ({ space, role: "editor" as const }))];
    const r = createInvite(app, "owner", { spaces, allowAny: !!o.any, note: o.note, days: Number(o.days) });
    console.log(`${base}/#/login?invite=${r.token}\n（只显示这一次；设置 → 成员 里可以撤销）`);
  });
user
  .command("add <name>")
  .description("登记一个用户（会建好 personal-<id> 个人空间）；用渠道 id 绑定他在飞书/Telegram/QQ 的身份")
  .option("--id <id>", "用户 id（默认由名称生成）")
  .option("--lark <openId>", "飞书 open_id")
  .option("--telegram <userId>", "Telegram 用户 id")
  .option("--onebot <userId>", "QQ / 微信桥账号")
  .option("--space <ids...>", "可以读的空间")
  .option("--edit <ids...>", "可以写的空间")
  .option("--email <email>", "邮箱：之后谁用这个邮箱来（飞书本企业账号、鉴权插件认出的身份），就对应到这个账号")
  .option("--login-any", "允许用主要登录方以外的方式登录网页（还没有飞书的人）")
  .action(async (name, o) => {
    const { createUser, linkIdentity, addMember, emailHolder, requireMembershipSpace, updateUser } = await import("./core/users.ts");
    const app = open();
    const holder = o.email ? emailHolder(app, o.email) : null;
    if (holder) throw new Error(`邮箱 ${o.email} 已经在账号 ${holder.name}（${holder.id}）上`);
    for (const space of [...(o.space ?? []), ...(o.edit ?? [])]) requireMembershipSpace(app, space);
    const u = createUser(app, { name, id: o.id, email: o.email ?? null });
    if (o.loginAny) updateUser(app, u.id, { settings: { loginAny: true } });
    for (const [ch, v] of [["lark", o.lark], ["telegram", o.telegram], ["onebot", o.onebot]] as const) if (v) linkIdentity(app, u.id, ch, String(v));
    for (const sp of o.space ?? []) addMember(app, sp, u.id, "reader");
    for (const sp of o.edit ?? []) addMember(app, sp, u.id, "editor");
    console.log(`已登记 ${u.id}（${u.name}${u.email ? `，${u.email}` : ""}），个人空间 personal-${u.id}`);
  });
user
  .command("link <userId> <channel> <externalId>")
  .description("绑定渠道身份（channel: lark | telegram | onebot）")
  .action(async (userId, channel, externalId) => {
    const { linkIdentity } = await import("./core/users.ts");
    linkIdentity(open(), userId, channel, externalId);
    console.log("已绑定");
  });
user
  .command("token <userId> [label]")
  .description("为用户生成 API 令牌（只显示一次）")
  .action(async (userId, label) => {
    const { createApiToken } = await import("./core/users.ts");
    console.log(createApiToken(open(), userId, label ?? ""));
  });
user
  .command("tokens [userId]")
  .description("列出 API 令牌（标签、创建与最近使用时间）")
  .action(async (userId?: string) => {
    const { listApiTokens } = await import("./core/users.ts");
    for (const t of listApiTokens(open(), userId)) console.log(`${t.user_id}  ${t.label || "（无标签）"}  创建 ${localStamp(t.created_at)}  最近使用 ${t.last_used_at ? localStamp(t.last_used_at) : "-"}`);
  });
user
  .command("revoke <userId> <label>")
  .description("按标签撤销令牌（配对是 peer:<名字>，网页链接是 web）")
  .action(async (userId: string, label: string) => {
    const { revokeApiTokens } = await import("./core/users.ts");
    console.log(`已撤销 ${revokeApiTokens(open(), userId, label)} 个令牌`);
  });
space
  .command("share <spaceId> <userId>")
  .description("让用户访问一个空间")
  .option("--edit", "允许写入（记忆、事项、页面）")
  .option("--remove", "取消访问")
  .action(async (spaceId, userId, o) => {
    const { addMember, removeMember } = await import("./core/users.ts");
    const app = open();
    if (o.remove) removeMember(app, spaceId, userId);
    else addMember(app, spaceId, userId, o.edit ? "editor" : "reader");
    console.log("已更新");
  });

program.command("uidesign").description("界面设计规范")
  .command("lint [paths...]")
  .description("用本机的设计规范检查源码，不需要 Agent 运行")
  .option("--spec <name>", "规范名（与 --space 二选一）")
  .option("--space <id>", "使用这个空间的规范（与 --spec 二选一）")
  .option("--dir <dir>", "要检查的目录，默认当前目录；paths 相对于该目录")
  .option("--base <ref>", "只检查相对这个提交或分支改动的行")
  .option("--json", "输出 JSON")
  .option("--max-warnings <n>", "提醒超过 n 条时退出码为 1")
  .exitOverride((err) => { if (err.exitCode !== 0) process.exit(2); })
  .action(async (paths: string[], opts) => {
    const { runLintCli } = await import("./uidesign/lint-cli.ts");
    const result = await runLintCli(home(), { ...opts, paths });
    if (result.exitCode === 2) console.error(result.stderr);
    else console.log(result.stdout);
    process.exitCode = result.exitCode;
  });

const wiki = program.command("wiki").description("Wiki：规划、写作、检查");
asksBackfillCommand(wiki.command("asks-backfill"), open, runJob);
missScoutCommand(wiki.command("miss-scout"), open, runJob);
wiki
  .command("plan <space>")
  .description("调查空间并规划目录，随后逐页写作")
  .option("-f, --focus <text>", "重点或用户")
  .option("--no-write", "只规划不写")
  .action(async (sp, o) => {
    const r = await runJob((app) => generateWiki(app, { spaceId: sp, focus: o.focus, autoWrite: o.write }), { stream: false, children: true });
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
    const r = await runJob((app) => createRun(app, { kind: "wiki-write", spaceId: sp, title: `写作：${o.title}`, input: { brief } }), { stream: false });
    console.log((r.output as { summary?: string }).summary ?? "");
  });
wiki
  .command("lint <space>")
  .description("检查并修正引用材料已变化的页面")
  .action(async (sp) => {
    const r = await runJob((app) => createRun(app, { kind: "wiki-lint", spaceId: sp, title: "检查受影响页面" }), { stream: false });
    console.log((r.output as { summary?: string }).summary ?? "");
  });
wiki
  .command("move <space> <from> <to>")
  .description("移动或改名一页；整个目录写成 cases/ kb/cases/（旧路径的链接会自动指到新位置）")
  .action(async (sp, from, to) => {
    const { movePages } = await import("./wiki/store.ts");
    const r = movePages(open(), sp, [{ from, to }], { actor: "user" });
    console.log(`已移动 ${r.moved.length} 页，改了 ${r.linksFixed} 个页面里的链接。`);
  });
wiki
  .command("organize <space>")
  .description("把顶层散落、挤在一个目录里的页面整理进合适的目录（wiki-organizer 角色）")
  .action(async (sp) => {
    const r = await runJob((app) => createRun(app, { kind: "wiki-organize", spaceId: sp, title: "整理 Wiki 目录" }), { stream: false });
    console.log((r.output as { summary?: string }).summary ?? "");
  });
wiki
  .command("export <space> <dir>")
  .description("把 Wiki 导出成普通 Markdown 目录（页面互链、材料引用改成仓库内相对链接，适合提交到仓库或在 GitHub 上看）")
  .option("--repo-root <dir>", "引用材料所在的仓库根目录（默认是空间关联的目录）")
  .action(async (sp, dir, o) => {
    const { exportWiki } = await import("./wiki/store.ts");
    const r = exportWiki(open(), sp, dir, { repoRoot: o.repoRoot });
    console.log(`已导出 ${r.pages} 页到 ${r.outDir}，${r.links} 处材料引用改成了相对链接。`);
  });
wiki
  .command("show <space> [slug]")
  .description("列出页面或打印一页")
  .action((sp, slug) => {
    const app = open();
    syncWiki(app, sp);
    if (!slug) for (const p of listPages(app, sp)) console.log(`${p.slug.padEnd(32)} ${p.title}${p.staleSources ? `  (${p.staleSources} 个引用材料已变化)` : ""}`);
    else {
      const p = readPage(app, sp, slug);
      console.log(`# ${p.meta.title}\n\n${p.body}`);
    }
  });

program
  .command("items")
  .description("查看事项")
  .option("-a, --all", "包括已完成")
  .action(() => {
    for (const i of listItems(open(), { status: program.commands.find((c) => c.name() === "items")!.opts().all ? "all" : "active" }))
      console.log(`${i.id}  [${i.kind}/${i.status}] ${i.title}${i.dueAt ? `  截止 ${i.dueAt}` : ""}${i.remindAt ? `  提醒 ${i.remindAt}` : ""}${i.waitingOn ? `  等待 ${i.waitingOn}` : ""}`);
  });
program
  .command("todo <title...>")
  .description("新建待办/提醒")
  .option("--remind <iso>", "提醒时间（ISO）")
  .option("--due <iso>", "截止时间（ISO）")
  .option("--kind <kind>", "todo | waiting | reminder | watch | decision", "todo")
  .action((title: string[], o) => {
    const i = upsertItem(open(), undefined, { title: title.join(" "), kind: o.kind, remindAt: o.remind, dueAt: o.due }, "user");
    console.log(`已创建 ${i.id}`);
  });

program
  .command("memory")
  .description("列出当前有效的记忆")
  .option("-s, --space <id>")
  .action((o) => {
    for (const m of listMemories(open(), { spaceId: o.space, status: "active" })) console.log(`${m.id}  [${m.kind}] ${m.subject ? m.subject + "：" : ""}${m.content}`);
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
    const r = await runJob((app) => createRun(app, { kind: "code", spaceId: sp, title: task.join(" ").slice(0, 80), input: { task: task.join(" "), checkCommand: o.check, repos, fromBranches } }), { stream: false });
    const out = r.output as { diffStat?: string; review?: string; verdict?: string };
    console.log(`${out.diffStat ?? ""}\n\n${out.review ?? ""}\n\n结论：${out.verdict ?? r.status}\n运行 id：${r.id}`);
  });

program
  .command("review-branch <space> <branch>")
  .description("评审已有分支：检出到独立工作区，取它从基线分叉以来的改动，按评审档位交给各评审项（只出意见，不改代码）")
  .option("--base <name>", "对照的基线分支（默认 origin 的默认分支）")
  .option("--repos <ids>", "分支所在的几个仓库空间，逗号分隔（默认就是 <space>；<space> 可以是项目空间）")
  .option("--task <text>", "需求说明和评审要求")
  .option("--tier <name>", "评审档位（id 或名字）")
  .option("--read <ids>", "评审者还要读的空间，逗号分隔（需求文档、迁移的源仓库、案例所在的空间）")
  .option("--no-fetch", "不先从 origin 拉取")
  .action(async (sp: string, branch: string, o) => {
    const repos = o.repos ? String(o.repos).split(",").map((s) => s.trim()).filter(Boolean) : [sp];
    const { createBranchReview } = await import("./agents/code.ts");
    const r = await runJob((app) => createBranchReview(app, { space: sp, repos, branch, base: o.base, task: o.task, reviewTier: o.tier, fetch: o.fetch, readSpaces: o.read ? String(o.read).split(",").map((s) => s.trim()).filter(Boolean) : undefined }), { stream: false });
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
    const app = open();
    const d = await import("./agents/digest.ts");
    const control = o.pause ? ["paused", o.pause] : o.resume ? ["active", o.resume] : o.stop ? ["stopped", o.stop] : null;
    const pace = { parallel: o.parallel, batch: o.batch, chars: o.chars, after: o.after };
    if (o.pace) d.updateDigestJob(app, o.pace, pace);
    else if (control) d.setDigestStatus(app, control[1], control[0] as "active");
    else if (sp) {
      if (!o.mode) throw new Error("要整理时给出 --mode triage 或 --mode digest");
      d.createDigestJob(app, { mode: o.mode, space: sp, title: o.title, goal: o.goal ?? "", agent: o.agent, ...pace, filter: { chat_id: o.chat, title_contains: o.titleContains, wiki_path_contains: o.wikiPath, kind: o.kind } });
    }
    console.log(d.digestStatusText(app));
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
    const app = open();
    const { branchIndexes, dropWorktreeSpace, indexBranch } = await import("./agents/worktree-index.ts");
    const { defaultBaseRef, fetchBranch, listBranches } = await import("./core/git.ts");
    const root = getSpace(app, sp).rootPath;
    if (!root) throw new Error(`空间 ${sp} 没有关联 Git 仓库`);
    if (o.fetch) fetchBranch(root, "*");
    if (o.index) {
      const r = await indexBranch(app, sp, o.index, { base: o.base });
      return void console.log(`分支 ${r.branch} 的索引${r.refreshed ? "已更新" : "已是最新"}（空间 ${r.space}，${r.commit.slice(0, 8)}，相对 ${r.baseRef}）：${r.files} 个文件，删除 ${r.deleted} 个`);
    }
    if (o.drop) {
      const s = branchIndexes(app, sp).find((x) => x.settings.branch === o.drop);
      if (!s) throw new Error(`没有分支 ${o.drop} 的索引`);
      await dropWorktreeSpace(app, s.id);
      return void console.log(`已删除分支 ${o.drop} 的索引`);
    }
    const indexed = new Set(branchIndexes(app, sp).map((s) => s.settings.branch));
    console.log(`默认基线：${defaultBaseRef(root) ?? "（无）"}`);
    for (const b of listBranches(root, 80)) console.log(`${indexed.has(b.name) ? "●" : " "} ${b.name.padEnd(40)} ${b.commit.slice(0, 8)}  ${b.at.slice(0, 10)}  ${b.subject.slice(0, 60)}`);
    if (indexed.size) console.log(`\n● 已建检索索引：omem search --space ${sp} --branch <分支> <问题>`);
  });

const roles = program.command("roles").description("内置角色（独立评审、编码、整理…）：自定义、恢复源码版本、合并源码更新");
roles
  .command("list", { isDefault: true })
  .description("列出内置角色和自定义状态")
  .action(async () => {
    const { listRoleStates } = await import("./agents/builtin-roles.ts");
    for (const r of listRoleStates(open())) console.log(`${r.customized ? (r.sourceChanged ? "△" : "✎") : " "} ${r.name.padEnd(16)} ${r.description}`);
    console.log("\n✎ 已自定义（知识库 _roles/ 下）；△ 自定义之后源码有更新：omem roles merge <名> 或 omem roles reset <名>");
  });
roles
  .command("customize <name>")
  .description("把源码版本复制到知识库，之后在网页 Agent 页或该文件里改")
  .action(async (name: string) => {
    const app = open();
    const { customizeRole } = await import("./agents/builtin-roles.ts");
    customizeRole(app, name);
    console.log(`已复制到 ${app.libraryDir}/_roles/${name}.md`);
  });
roles
  .command("reset <name>")
  .description("恢复为源码版本（自定义的内容留在知识库 Git 历史里）")
  .action(async (name: string) => {
    const { resetRole } = await import("./agents/builtin-roles.ts");
    resetRole(open(), name);
    console.log(`${name} 已恢复为源码版本`);
  });
roles
  .command("merge <name>")
  .description("把源码的更新合并进自定义版本；有冲突时交给模型合并（后台运行）")
  .action(async (name: string) => {
    const { mergeRole } = await import("./agents/builtin-roles.ts");
    const app = open();
    const r = mergeRole(app, name);
    if (!r.conflicts) return void console.log(`${name} 已合并，没有冲突`);
    const run = await runJob((a) => createRun(a, { kind: "role-merge", spaceId: "personal", title: `合并内置角色 ${name} 的源码更新`, lane: `role-merge:${name}`, input: { role: name } }), { stream: false });
    console.log(`${r.conflicts} 处冲突，模型合并：${run.status}${run.error ? `（${run.error}）` : ""}`);
  });

const skillsCmd = program.command("skills").description("技能分组，以及接管 Codex、Claude Code、TraeX 等 Agent 自带的技能目录（docs/v2/agent-skills.md）");
skillsCmd
  .command("status", { isDefault: true })
  .description("各 Agent 的技能目录、接管开关、上次收取和分组")
  .action(async () => {
    const m = await import("./agents/agent-skills.ts");
    const app = open();
    const st = m.takeOverStatus(app);
    console.log(`接管：${st.takeOver ? `开（每 ${st.everyMinutes} 分钟收一次）` : "关"}`);
    for (const d of st.dirs) console.log(`  ${d.exists ? "✓" : "·"} ${d.path}  ${d.agents.join("、") || "额外目录"}${d.write ? "（写入 omem 说明和总入口）" : ""}${d.exists ? `：${d.skills} 个未接管的技能` : ""}`);
    if (st.last) console.log(`上次收取 ${st.last.at}：新收 ${st.last.adopted.length}，更新 ${st.last.updated.length}，同名保留库里的 ${st.last.conflicts.length}`);
    const groups = m.listSkillGroups(app);
    if (groups.length) console.log("\n分组：");
    for (const g of groups) console.log(`  ${g.enabled ? " " : "×"} ${g.id.padEnd(20)} 启用 ${g.enabledCount}/${g.count}  ${g.title !== g.id ? g.title : ""}${g.purposes.filter((p) => p.purpose).length ? `  用途：${g.purposes.filter((p) => p.purpose).map((p) => p.purpose).join("、")}` : ""}`);
  });
skillsCmd
  .command("take-over")
  .description("收一次：把 Agent 目录里的技能移进 omem 的库（材料备份），目录里只留 omem 说明和每个分组的总入口")
  .option("--dry-run", "只列出会收哪些，不动文件")
  .option("--on", "同时打开定时接管（之后新装进来的也会收走）")
  .action(async (o: { dryRun?: boolean; on?: boolean }) => {
    const m = await import("./agents/agent-skills.ts");
    const app = open();
    const r = m.sweepNow(app, { dryRun: o.dryRun });
    const verb = o.dryRun ? "会" : "已";
    console.log(`${verb}新收 ${r.adopted.length} 个，更新 ${r.updated.length} 个，没变 ${r.unchanged.length} 个；${verb}从 Agent 目录移走 ${r.removed} 项${r.backup ? `（材料在 ${r.backup}）` : ""}`);
    if (r.conflicts.length) console.log(`库里已有同名的技能，保留库里的：${r.conflicts.join("、")}`);
    for (const s of r.skipped) console.log(`跳过 ${s.path}：${s.reason}`);
    for (const e of r.entries ?? []) console.log(`${e.dir}：${o.dryRun ? "会留下" : "写入"} ${e.written.join("、") || "（没有变化）"}${e.removed.length ? `，去掉 ${e.removed.join("、")}` : ""}`);
    if (o.on && !o.dryRun) {
      const { saveConfig } = await import("./core/config.ts");
      app.config.agentSkills = { ...app.config.agentSkills, takeOver: true };
      saveConfig(app.config, app.home);
      console.log("已打开定时接管（服务在运行的话 omem service restart 后生效，或在网页 Agent 页 → 技能里打开）");
    }
  });
skillsCmd
  .command("restore [backup]")
  .description("撤销一次收取：材料放回 Agent 目录、去掉 omem 写的入口，并关掉接管（技能仍留在库里）")
  .action(async (backup?: string) => {
    const m = await import("./agents/agent-skills.ts");
    const app = open();
    const r = m.restoreAgentSkills(app, backup);
    const { saveConfig } = await import("./core/config.ts");
    app.config.agentSkills = { ...app.config.agentSkills, takeOver: false };
    saveConfig(app.config, app.home);
    console.log(`已还原 ${r.backup}：放回 ${r.restored.length} 项${r.kept.length ? `，${r.kept.length} 项原处已有东西没动` : ""}；接管已关闭`);
  });
skillsCmd
  .command("group <name> <group>")
  .description("把技能放进分组（group 写 - 表示移出分组）")
  .option("--purpose <text>", "它在组里的用途")
  .action(async (name: string, group: string, o: { purpose?: string }) => {
    const m = await import("./agents/agent-skills.ts");
    m.organizeSkills(open(), { skills: [{ name, group: group === "-" ? null : group, ...(o.purpose !== undefined ? { purpose: o.purpose } : {}) }] }, "user");
    console.log("已更新");
  });

const replay = program.command("replay").description("夜间复盘：回到提问时重答过去的问题，基线和只改一处的变体对比（docs/v2/replay.md）");
replay
  .command("list", { isDefault: true })
  .description("状态（定时、replay-judge 的模型、上次结果）和最近的复盘")
  .option("--limit <n>", "最多几条", Number)
  .action(async (o) => {
    const m = await import("./agents/replay.ts");
    const app = open();
    const s = m.replayStatus(app);
    console.log(`定时：${s.enabled ? `打开（${s.cron}）` : "关闭"} · 每晚 ${s.max} 题 · 评判：${s.judge ? [s.judge.profile, s.judge.model, s.judge.effort].filter(Boolean).join(" · ") : "未选"}${s.judge?.sameFamilyAsAssistant ? "（和主助手同一家，评判可能偏向同类回答）" : ""}`);
    if (s.notice) console.log(s.notice);
    if (s.last) console.log(`上次：${JSON.stringify(s.last)}`);
    for (const r of m.listReplays(app, { limit: o.limit ?? 20 }))
      console.log(`\n${r.at.slice(0, 16)} ${r.id} [${r.verdictLabel}] ${r.axis} ${r.axisLabel} · ${m.SIGNAL_LABEL[r.signal as keyof typeof m.SIGNAL_LABEL] ?? r.signal}${r.taskType ? ` · ${r.taskType}` : ""}\n  ${r.question}${r.reason ? `\n  ${r.reason}` : ""}${r.effects.map((e) => `\n  · ${e.status} ${e.effect} ${e.targetId ?? ""} ${e.note}`).join("")}`);
  });
replay
  .command("run")
  .description("立即复盘：不带参数按选题规则挑 replay.max 题；--run 指定一次问答或档案运行，--axis 指定轴")
  .option("--run <id>", "要复盘的运行 id")
  .option("--axis <axis>", "R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1")
  .action(async (o) => {
    const local = open();
    const remote = await runningServer(local);
    if (remote) {
      const res = await fetch(`${remote}/api/replays/run`, { method: "POST", headers: { "content-type": "application/json", ...(local.config.token ? { authorization: `Bearer ${local.config.token}` } : {}) }, body: JSON.stringify({ runId: o.run, axis: o.axis }) });
      const body = (await res.json()) as { skipped?: string | null; runs?: string[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? res.statusText);
      console.log(body.skipped ?? (body.runs?.length ? `已排队 ${body.runs.length} 题（服务里一题一题地跑）：${body.runs.join(" ")}` : "最近没有可以复盘的问题"));
      return;
    }
    const booted = await boot(home(), { port: 0, quiet: true, background: false });
    try {
      const m = await import("./agents/replay.ts");
      const r = await m.scheduleReplays(booted.app, { runId: o.run, axis: o.axis });
      if (r.skipped) return void console.log(r.skipped);
      if (!r.runs.length) return void console.log("最近没有可以复盘的问题");
      for (const id of r.runs) {
        const done = await waitForRun(booted.app, id);
        console.log(`${done.status === "done" ? "✓" : "✗"} ${done.title}${done.error ? `：${done.error}` : (done.output as { summary?: string }).summary ? `\n  ${(done.output as { summary?: string }).summary}` : ""}`);
      }
    } finally {
      await booted.server.close();
    }
  });

const evals = program.command("eval").description("评测集：把问过的问题固定成题，用不同的模型、提示词、技能重跑并对比（docs/v2/evals.md）");
/** Writes go through the running service when there is one (it holds the queue); reading uses the database directly. */
async function evalApi<T>(local: App, method: string, path: string, body?: unknown): Promise<T | null> {
  const remote = await runningServer(local);
  if (!remote) return null;
  const res = await fetch(`${remote}${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(local.config.token ? { authorization: `Bearer ${local.config.token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const out = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(out.error ?? res.statusText);
  return out;
}
const evalStatusWord: Record<string, string> = { queued: "排队中", running: "进行中", done: "完成", failed: "失败" };
const pctOf = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
evals
  .command("list", { isDefault: true })
  .description("评测集里的题和最近的评测")
  .option("--tag <标签>", "只看带这个标签的题")
  .option("--all", "也列出过期和淘汰的题")
  .option("--limit <n>", "最多几题", Number)
  .action(async (o) => {
    const app = open();
    const [{ listCases }, { listEvals, evalStatus, summaryLine }] = await Promise.all([import("./evals/cases.ts"), import("./evals/run.ts")]);
    const st = evalStatus(app);
    console.log(`题：${st.cases.active} 道在用${st.cases.stale ? `，${st.cases.stale} 道过期` : ""}${st.cases.byAssistant ? `（其中 ${st.cases.byAssistant} 道是助手挑的）` : ""} · 评判：${st.judge ? [st.judge.profile, st.judge.model].filter(Boolean).join(" · ") : "未选"}`);
    if (st.notice) console.log(st.notice);
    for (const c of listCases(app, { status: o.all ? "all" : "active", tag: o.tag, limit: o.limit ?? 50 }))
      console.log(`\n${c.createdAt.slice(0, 10)} ${c.id} [${c.addedBy === "assistant" ? "助手挑的" : "本人收的"}${c.status !== "active" ? `，${c.status === "stale" ? "过期" : "淘汰"}` : ""}${c.complete ? "" : "，材料不全"}${c.reference || c.rubric.length ? "" : "，没有参考答案"}]${c.tags.length ? ` #${c.tags.join(" #")}` : ""}\n  ${c.title}${c.missing.map((m) => `\n  · ${m}`).join("")}`);
    const runs = listEvals(app, { limit: 10 });
    if (runs.length) console.log("\n最近的评测：");
    for (const r of runs) console.log(`${r.createdAt.slice(0, 16)} ${r.id} [${evalStatusWord[r.status] ?? r.status}] ${r.title}（${r.progress}/${r.cases} 题）${r.summary ? `\n  ${summaryLine(r.summary)}` : ""}`);
  });
evals
  .command("add")
  .description("把一段会话收进评测集：冻结每一轮的证据和外部查询返回")
  .requiredOption("--run <id>", "段内任一已结束问答的运行 id")
  .addOption(new Option("--scope <scope>", "收整段会话，或只收这一轮").choices(["session", "turn"]).default("session"))
  .option("--from <id>", "从段内这一轮开始收（含这一轮）")
  .option("--to <id>", "收到段内这一轮为止（含这一轮）")
  .option("--reference <text>", "参考答案")
  .option("--point <text...>", "评分要点，可以写多条")
  .option("--tag <tags...>", "标签")
  .action(async (o) => {
    const local = open();
    const input = { scope: o.scope, from: o.from, to: o.to, reference: o.reference, rubric: o.point, tags: o.tag };
    const { collectCase } = await import("./evals/cases.ts");
    const c = (await evalApi<Awaited<ReturnType<typeof collectCase>>>(local, "POST", "/api/evals/cases", { runId: o.run, ...input })) ?? await collectCase(local, o.run, { ...input, by: "owner" });
    console.log(`已收进评测集：${c.id} ${c.title}${c.kind === "session" ? `（${c.turns.length} 轮）` : ""}\n  冻结了 ${c.materials.sources} 份材料、${c.materials.memories} 条记忆、${c.materials.pages} 个页面；外部查询 ${c.materials.calls.outside + c.materials.calls.commands} 次${c.materials.calls.lost ? `（${c.materials.calls.lost} 次没录全）` : ""}`);
    for (const m of c.missing) console.log(`  · 材料不全：${m}`);
  });
evals
  .command("case <id>")
  .description("看一道题：参考答案、评分要点、冻结了哪些材料和哪些调用、现在还稳不稳")
  .action(async (id: string) => {
    const { caseMaterials } = await import("./evals/cases.ts");
    const m = caseMaterials(open(), id);
    const c = m.case;
    const standing = { live: "和库里一致", frozen: "库里变了，用冻结的", gone: "没有了" } as const;
    console.log(`${c.id} ${c.title}\n提问时间：${c.asOf} · 空间 ${c.spaceId} · ${c.addedBy === "assistant" ? "助手挑的" : "本人收的"}${c.baseRunId ? ` · 来自运行 ${c.baseRunId}` : ""}`);
    console.log(`现在：${{ stable: "材料稳定", frozen: "要用冻结副本", drifted: "已经漂了" }[m.health.health]}${m.health.notes.map((n) => `\n  · ${n}`).join("")}`);
    console.log(`\n问题：${c.question}\n\n参考答案：${c.reference || "（没有）"}${c.rubric.length ? `\n评分要点：${c.rubric.map((p) => `\n  ${p.id}. ${p.text}`).join("")}` : ""}`);
    if (m.sources.length) console.log(`\n材料：${m.sources.map((s) => `\n  ${s.role === "cited" ? "引用" : "读过"} ${s.id} ${s.title}（${s.whole ? "全文" : "片段"}，${standing[s.standing]}）`).join("")}`);
    if (m.pages.length) console.log(`\n页面：${m.pages.map((p) => `\n  ${p.role === "cited" ? "引用" : "读过"} ${p.id}（${standing[p.standing]}）`).join("")}`);
    if (m.memories.length) console.log(`\n记忆：${m.memories.map((x) => `\n  ${x.role === "cited" ? "引用" : "用到"} ${x.id} ${x.content.replace(/\s+/g, " ").slice(0, 60)}`).join("")}`);
    const how = { live: "重跑时现查", replay: "按录像回答", lost: "没录全", write: "写入，不重放" } as const;
    if (m.calls.length) console.log(`\n调用：${m.calls.map((x) => `\n  ${x.t === "command" ? "$" : "·"} ${x.name} ${x.args.slice(0, 100)} → ${how[x.how as keyof typeof how]}`).join("")}`);
  });
evals
  .command("edit <id>")
  .description("改一道题的参考答案、评分要点、标签，或固定住（漂了也留在题集里）")
  .option("--reference <text>", "参考答案")
  .option("--point <text...>", "评分要点（整组替换）")
  .option("--tag <tags...>", "标签（整组替换）")
  .option("--pin", "固定住")
  .option("--unpin", "取消固定")
  .option("--restore", "把过期的题放回题集")
  .action(async (id: string, o) => {
    const local = open();
    const patch = { ...(o.reference !== undefined ? { reference: o.reference } : {}), ...(o.point ? { rubric: o.point } : {}), ...(o.tag ? { tags: o.tag } : {}), ...(o.pin ? { pinned: true } : o.unpin ? { pinned: false } : {}), ...(o.restore ? { status: "active" as const } : {}) };
    const { updateCase } = await import("./evals/cases.ts");
    const c = (await evalApi<Awaited<ReturnType<typeof updateCase>>>(local, "PATCH", `/api/evals/cases/${id}`, patch)) ?? await updateCase(local, id, patch);
    console.log(`已更新 ${c.id}：${c.reference ? "有参考答案" : "没有参考答案"}，${c.rubric.length} 条评分要点${c.pinned ? "，已固定" : ""}`);
  });
evals
  .command("rm <id>")
  .description("从评测集删掉一道题（冻结的材料一起删）")
  .action(async (id: string) => {
    const local = open();
    if (!(await evalApi(local, "DELETE", `/api/evals/cases/${id}`))) (await import("./evals/cases.ts")).deleteCase(local, id);
    console.log("已删除");
  });
evals
  .command("run")
  .description("跑一次评测：一个题集 × 一个或几个配置，同一时间并排跑")
  .option("--set <题集>", "default（在用的题）、all、tag:<标签>，或用逗号分开的题 id", "default")
  .option("--config <config...>", "每个 --config 是一套配置，字段用 ; 分开：ai=<后端>[,<模型>[,<档位>]]；role=source|@<提交>|file:<路径>；skill=+<名字>[@<提交>]|-<名字>|<名字>@<提交>；pairing=off|scout；pair-ai=<帮查后端>[,<模型>[,<档位>]]；note=<补充说明>；label=<名字>。不写就是现在的设置")
  .option("--title <text>", "这次评测的名字")
  .option("--no-wait", "排上队就返回，不等结果")
  .action(async (o) => {
    const local = open();
    const { parseConfig, summaryLine } = await import("./evals/run.ts");
    const configs = ((o.config as string[] | undefined) ?? [""]).map((c) => parseConfig(c));
    const body = { set: o.set, configs, title: o.title };
    type Started = { id: string; runId: string; cases: number; configs: { key: string; label: string }[] };
    type Shown = { status: string; progress: number; cases: number; summary: Parameters<typeof summaryLine>[0] | null };
    const viaService = await evalApi<Started>(local, "POST", "/api/evals/runs", body);
    if (viaService) {
      console.log(`评测 ${viaService.id}：${viaService.cases} 题 × ${viaService.configs.map((c) => `${c.key} ${c.label}`).join(" / ")}`);
      if (o.wait === false) return void console.log(`已排队。结果：omem eval show ${viaService.id}`);
      // The evaluation runs in the service; one poll that does not get through (the service busy or restarting) is not its end.
      for (let last = -1, missed = 0; ; ) {
        await new Promise((r) => setTimeout(r, 3000));
        const e = await evalApi<Shown>(local, "GET", `/api/evals/runs/${viaService.id}`).catch(() => null);
        if (!e) {
          if (++missed >= 40) throw new Error(`连不上 omem 服务了。评测在服务里接着跑，结果：omem eval show ${viaService.id}`);
          continue;
        }
        missed = 0;
        if (e.progress !== last) process.stderr.write(`\x1b[2m${(last = e.progress)}/${e.cases} 题\x1b[0m\n`);
        if (e.status === "done" || e.status === "failed") return void console.log(`${e.status === "done" ? "✓" : "✗"} ${e.summary ? summaryLine(e.summary) : ""}\n对照：omem eval show ${viaService.id} --compare A,B`);
      }
    }
    const booted = await boot(home(), { port: 0, quiet: true, background: false });
    try {
      const m = await import("./evals/run.ts");
      const started = m.startEval(booted.app, body);
      console.log(`评测 ${started.id}：${started.cases} 题 × ${started.configs.map((c) => `${c.key} ${c.label}`).join(" / ")}`);
      const done = await waitForRun(booted.app, started.runId);
      console.log(`${done.status === "done" ? "✓" : "✗"} ${done.error ?? (done.output as { summary?: string }).summary ?? ""}\n对照：omem eval show ${started.id} --compare A,B`);
    } finally {
      await booted.server.close();
    }
  });
evals
  .command("show <id>")
  .description("一次评测的结果；--compare A,B 按题对照两个配置")
  .option("--compare <a,b>", "对照两个配置，例如 A,B")
  .option("--json", "输出 JSON")
  .action(async (id: string, o) => {
    const app = open();
    const m = await import("./evals/run.ts");
    if (o.compare) {
      const [a, b] = String(o.compare).split(/[,\s]+/);
      const c = m.compareConfigs(app, id, a, b);
      if (o.json) return void console.log(JSON.stringify(c, null, 1));
      console.log(`${c.a.key} ${c.a.label}  对  ${c.b.key} ${c.b.label}\n${c.a.key} 更好 ${c.tally.a} 题 · 持平 ${c.tally.tie} 题 · ${c.b.key} 更好 ${c.tally.b} 题${c.tally.none ? ` · ${c.tally.none} 题没比出来` : ""}`);
      const word = { met: "达到", partial: "部分", missed: "没达到" } as Record<string, string>;
      for (const r of c.rows)
        console.log(`\n${r.better === "a" ? `${c.a.key} 更好` : r.better === "b" ? `${c.b.key} 更好` : r.better === "tie" ? "持平" : "没比"}  ${r.title}  （${c.a.key} ${r.a ? (r.a.status === "done" ? pctOf(r.a.score) : r.a.status) : "—"} / ${c.b.key} ${r.b ? (r.b.status === "done" ? pctOf(r.b.score) : r.b.status) : "—"}）${r.a?.live || r.b?.live ? ` · 实时查询：${c.a.key} ${r.a?.live ?? 0} 次 / ${c.b.key} ${r.b?.live ?? 0} 次` : ""}${r.reason ? `\n  ${r.reason}` : ""}${r.points.map((p) => `\n  · 要点 ${p.id}「${p.text}」：${c.a.key} ${word[p.a]}，${c.b.key} ${word[p.b]}`).join("")}`);
      return;
    }
    const e = m.getEval(app, id);
    if (o.json) return void console.log(JSON.stringify(e, null, 1));
    console.log(`${e.id} [${evalStatusWord[e.status] ?? e.status}] ${e.title}\n题集：${e.set} · ${e.progress}/${e.cases} 题 · 评判：${[e.judge.profile, e.judge.model].filter(Boolean).join(" · ") || "—"}${e.judge.sameFamily ? "（和被测的同一家，可能偏向同类回答）" : ""}`);
    if (e.summary) console.log(m.summaryLine(e.summary));
    for (const r of e.rows)
      console.log(`\n${r.title}${r.deleted ? "（题已删除）" : ""}${Object.values(r.results).map((x) => `\n  ${x.config} [${{ done: "完成", failed: "没跑完", skipped: "已经漂了，没计分", void: "作废" }[x.status] ?? x.status}${x.health === "frozen" ? "，用了冻结副本" : ""}] ${x.status === "done" ? `要点 ${pctOf(x.score)}` : x.error ?? x.healthNote}${x.misses.length ? `，${x.misses.length} 次查询当时没有数据` : ""}${x.live.length ? `，${x.live.length} 次实时查询（${[...new Set(x.live.map(call => call.name))].join("、")}）` : ""}`).join("")}${r.pairs.map((p) => `\n  ${p.a} 对 ${p.b}：${p.verdict === "tie" ? "持平" : `${p.verdict === "a" ? p.a : p.b} 更好`}${p.reason ? `（${p.reason}）` : ""}`).join("")}`);
  });
evals
  .command("retrieval")
  .description("检索评测（不起 Agent）：用每道题的问题查现在的索引，看当时引用的证据排在哪（nDCG@10、Recall@10/50、MRR@10）")
  .option("--set <题集>", "default、all、tag:<标签>，或用逗号分开的题 id", "default")
  .option("--no-rerank", "不重排，只看融合后的顺序")
  .option("--rerank-model <id>", "这次用另一个重排模型（只在这个命令的进程里生效）")
  .option("--rerank-top <n>", "重排前多少条", Number)
  .option("--no-vector", "不用向量，只用全文")
  .option("--no-fts", "不用全文，只用向量")
  .option("--fts-weight <w>", "有向量时全文那一路的权重", Number)
  .option("--json", "输出 JSON")
  .action(async (o) => {
    const app = open();
    // These only change this process's copy of the settings: the running service keeps its own.
    if (o.rerankModel) app.config.rerank = { ...app.config.rerank, enabled: true, model: o.rerankModel };
    if (o.rerankTop) app.config.rerank = { ...app.config.rerank, top: o.rerankTop };
    const { evalRetrieval } = await import("./evals/retrieval.ts");
    const routes = o.vector === false || o.fts === false ? { ...(o.vector === false ? { vector: false } : {}), ...(o.fts === false ? { fts: false, symbol: false } : {}) } : undefined;
    const r = await evalRetrieval(app, { set: o.set, rerank: o.rerank === false ? false : undefined, routes, ftsWeight: o.ftsWeight });
    if (o.json) return void console.log(JSON.stringify(r, null, 1));
    const p = (x: number) => (100 * x).toFixed(2);
    console.log(`${r.mode} · ${r.cases} 题有标准证据${r.withoutEvidence ? `（另有 ${r.withoutEvidence} 题原回答没有引用，不计）` : ""}\nnDCG@10 ${p(r.ndcg10)} · Recall@10 ${p(r.recall10)} · Recall@50 ${p(r.recall50)} · MRR@10 ${p(r.mrr10)} · 平均 ${r.avgMs}ms`);
    for (const row of r.rows.filter((x) => x.found10 < x.gold).slice(0, 30)) console.log(`\n前 10 条里找到 ${row.found10}/${row.gold}  ${row.title}${row.missed.length ? `\n  前 50 条里也没有：${row.missed.slice(0, 5).join("、")}` : ""}`);
  });
evals
  .command("collect")
  .description("现在就按每晚的规则收一次题（被本人纠正过、得到负面表情的问答），并清掉过期的工具录像")
  .action(async () => {
    const r = (await import("./evals/cases.ts")).collectNightly(open());
    console.log(`收了 ${r.added.length} 题${r.added.length ? `：${r.added.join(" ")}` : ""}${r.retired ? `，淘汰 ${r.retired} 道最早的` : ""}${r.swept ? `，清掉 ${r.swept} 份过期的工具录像` : ""}`);
  });

const agents = program.command("agents").description("Agent 后端：列出、从 ACP 注册表添加");
agents
  .command("list", { isDefault: true })
  .description("列出 Agent 配置（✓ 已安装）")
  .option("--all", "也列出未安装的")
  .action(async (o) => {
    const app = open();
    const { catalogEntry, installHint } = await import("./agents/catalog.ts");
    const all = listAgentProfiles(app);
    for (const p of all.filter((p) => p.installed))
      console.log(p.transport === "doubao" ? `✓ ${p.id.padEnd(12)} ${p.transport.padEnd(10)} 豆包 OpenAPI（omem doubao status）` : `✓ ${p.id.padEnd(12)} ${p.transport.padEnd(10)} ${p.command} ${p.args.join(" ")}${p.model ? `  model=${p.model}` : ""}${p.effort ? ` effort=${p.effort}` : ""}`);
    const missing = all.filter((p) => !p.installed);
    if (o.all) for (const p of missing) {
      if (p.transport === "doubao") { console.log(`· ${p.id.padEnd(12)} 豆包 OpenAPI：omem doubao auth 授权后可用`); continue; }
      if (p.install && !catalogEntry(p.id)) { console.log(`· ${p.id.padEnd(12)} ${p.command}  安装：${p.install}`); continue; }
      const e = catalogEntry(p.id);
      console.log(`· ${p.id.padEnd(12)} ${p.command} ${p.args.join(" ")}${e ? `  安装：${installHint(e) || "见官网"}` : ""}`);
    }
    else if (missing.length) console.log(`\n另有 ${missing.length} 个未安装（${missing.map((p) => p.id).join("、")}），--all 查看安装方式；ACP 注册表里更多：omem agents registry`);
    console.log(`\n配置文件：${configPath(app.home)}（agents.default / agents.roles / agents.profiles）`);
  });
agents
  .command("registry")
  .description("列出官方 ACP 注册表中的 Agent 及本机可用的运行方式")
  .action(async () => {
    const { fetchRegistry, registryOptions, platformKey } = await import("./agents/catalog.ts");
    const list = await fetchRegistry();
    for (const a of list) {
      const ways = registryOptions(a).map((o) => `${o.kind}${o.available ? "" : "(缺)"}`).join(" / ") || `无 ${platformKey()} 版本`;
      console.log(`${a.id.padEnd(22)} ${a.name.padEnd(22)} v${a.version.padEnd(12)} ${ways}`);
    }
    console.log("\n添加：omem agents add <id> [--via npx|uvx|binary]");
  });
agents
  .command("add <id>")
  .description("添加 Agent：内置目录里的 id（npm 全局安装或 npx），或 ACP 注册表里的 id（npx / uvx / 下载二进制）")
  .option("--via <how>", "global | npx | uvx | binary")
  .option("--default", "设为默认 Agent")
  .action(async (id: string, o) => {
    const app = open();
    const { catalogEntry, catalogProfile, npxProfile, fetchRegistry } = await import("./agents/catalog.ts");
    const { addRegistryAgent } = await import("./setup.ts");
    const { saveConfig } = await import("./core/config.ts");
    const { commandExists } = await import("./agents/spawn.ts");
    const { spawnSync } = await import("node:child_process");
    const e = catalogEntry(id);
    let p;
    if (e && commandExists(e.command) && !o.via) p = catalogProfile(e);
    else if (e?.npm && (o.via === "npx" || (!o.via && !commandExists("npm")))) {
      p = npxProfile(e);
      app.config.agents.profiles = [...app.config.agents.profiles.filter((x) => x.id !== p!.id), p];
    } else if (e?.npm && (!o.via || o.via === "global")) {
      if (spawnSync("npm", ["i", "-g", e.npm], { stdio: "inherit", shell: process.platform === "win32" }).status !== 0) throw new Error("npm 安装失败");
      p = catalogProfile(e);
    } else {
      const agent = (await fetchRegistry()).find((a) => a.id === id);
      if (!agent) throw new Error(e ? `${e.name}：${e.install ?? "请按官方说明安装"}` : `内置目录和 ACP 注册表里都没有 ${id}（omem agents registry 查看）`);
      p = await addRegistryAgent(agent, app.config, app.home, o.via);
    }
    if (o.default) app.config.agents.default = p.id;
    saveConfig(app.config, app.home);
    console.log(`✓ ${p.id} → ${p.command} ${p.args.join(" ")}\n第一次使用前，先在终端直接运行该 Agent 登录一次。`);
  });

/** What an outside agent (omem mcp, or omem tool without a run token) may use: everything but delegating code. */
function externalToolContext(o: { readOnly?: boolean; space?: string }) {
  const app = open();
  // An agent working inside a repository gets that repository's space (and its related ones) by default.
  const spaceId = o.space ? getSpace(app, o.space).id : (spaceForDir(app, process.cwd()) ?? "personal");
  const tools = new Set(toolSchemas(o.readOnly ? READ_ONLY_TOOLS : null).map((t) => t.name).filter((n) => !ROLE_TOOLS.includes(n) && n !== "delegate_code" && n !== "review_branch"));
  return { app, runId: null, spaceId, spaces: null, tools, actor: "agent" as const };
}


type PeerToolOptions = { peer: string; space?: string; spaces?: string; readOnly?: boolean; session?: string; agent?: string; model?: string; effort?: string };

/**
 * The tools of another device (omem peer): list and call go to its `/api/peer/tools` and
 * `/api/peer/tool` through the same peer client as `omem peer call` — straight from this
 * machine's peers.json, so the local service need not be running; a peer behind a middle node goes
 * through that node's forwarding, which needs no update. One session = one run on the peer.
 */
async function peerToolBackend(o: PeerToolOptions, defaultSession: string) {
  const app = open();
  const { nodeId, peerJson, findPeer } = await import("./core/peers.ts");
  if (!findPeer(app, o.peer)) throw new Error(`没有名为 ${o.peer} 的设备（omem peer list 查看）`);
  const scope = {
    caller: nodeId(app),
    space: o.space,
    spaces: o.spaces ? o.spaces.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    readOnly: o.readOnly || undefined,
    agent: o.agent || process.env.OMEM_AGENT || process.env.OMEM_PEER_AGENT || undefined,
    model: o.model || process.env.OMEM_MODEL || process.env.OMEM_PEER_MODEL || undefined,
    effort: o.effort || process.env.OMEM_EFFORT || process.env.OMEM_PEER_EFFORT || undefined,
  };
  const session = o.session || process.env.OMEM_SESSION || process.env.OMEM_PEER_SESSION || defaultSession;
  const query = new URLSearchParams(Object.entries({ ...scope, spaces: scope.spaces?.join(","), readOnly: scope.readOnly ? "1" : undefined }).filter((e): e is [string, string] => typeof e[1] === "string")).toString();
  return {
    list: async () => (await peerJson<{ tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] }>(app, o.peer, `/api/peer/tools?${query}`, undefined, 30_000)).tools,
    call: async (name: string, args: unknown): Promise<{ text: string; isError: boolean }> => {
      try {
        const r = await peerJson<{ text: string; isError: boolean }>(app, o.peer, "/api/peer/tool", { ...scope, session, name, args }, 15 * 60_000);
        return { text: r.text, isError: r.isError };
      } catch (e) {
        return { text: `调用失败：${(e as Error).message}`, isError: true };
      }
    },
  };
}

program
  .command("mcp")
  .description("以 stdio MCP 服务暴露 omem 工具（供 Claude Code、Codex 等直接使用个人库）")
  .option("--read-only", "只开放读取类工具")
  .option("--space <id>", "默认空间（不填时按当前目录找关联了它的空间，找不到用 personal）")
  .option("--url <地址>", "使用远程 omem（以你自己的身份；凭据取 OMEM_TOKEN、OMEM_AUTH_CMD 或 omem login 存下的）；也可用环境变量 OMEM_URL")
  .option("--remote <name>", "使用 omem remote add 存下的远程地址")
  .option("--peer <id>", "使用本人另一台配对过的设备上的库：工具在那台机器上执行，不含对外发消息、交办、唤醒这类的工具；每个 MCP 会话在对方记成一条运行")
  .option("--spaces <ids>", "远程或 --peer 时只开放这些空间（逗号分隔）")
  .option("--session <name>", "远程或 --peer 时的会话名（对方一个会话一条运行；默认每个 MCP 进程一个）")
  .option("--agent <name>", "远程或 --peer 时在对方运行记录里登记的 Agent 名（如 claude-code；也可用环境变量 OMEM_AGENT）")
  .option("--model <id>", "远程或 --peer 时登记的模型（也可用 OMEM_MODEL）")
  .option("--effort <level>", "远程或 --peer 时登记的推理强度（也可用 OMEM_EFFORT）")
  .action(async (o) => {
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    const remote = o.peer ? null : resolveRemote(o);
    if (remote) {
      const backend = remoteToolBackend(remote, clientInfo(o, `mcp-${clientName()}-${Date.now().toString(36)}`));
      await createMcpServer(backend).connect(new StdioServerTransport());
      return;
    }
    if (o.peer) {
      const { nodeId } = await import("./core/peers.ts");
      const backend = await peerToolBackend(o, `mcp-${nodeId(open())}-${Date.now().toString(36)}`);
      await createMcpServer(backend).connect(new StdioServerTransport());
      return;
    }
    const ctx = externalToolContext(o);
    const server = createMcpServer({ list: async () => mcpTools(contextToolNames(ctx)), call: (name, args) => callTool(ctx, name, args) });
    await server.connect(new StdioServerTransport());
  });

addRemoteCommands(program);

program
  .command("tool")
  .description("在终端里调用 omem 工具（omem tool help 看说明）；omem 运行里的 Agent 带着本次运行的权限（OMEM_TOKEN）")
  .argument("[name]", "工具名；help 看说明；不填列出能用的工具")
  .argument("[args...]", "JSON 参数，或 键=值（值是 JSON 就按 JSON 解析）；help 后面跟工具名或分组")
  .option("-f, --file <path>", "从文件读 JSON 参数（- 为标准输入）")
  .option("--read-only", "没有运行令牌时只开放读取类工具")
  .option("--space <id>", "没有运行令牌时的默认空间")
  .option("--url <地址>", "在远程 omem 上调用（以你自己的身份；凭据取 OMEM_TOKEN、OMEM_AUTH_CMD 或 omem login 存下的）；也可用环境变量 OMEM_URL")
  .option("--remote <name>", "在 omem remote add 存下的远程地址上调用")
  .option("--peer <id>", "在本人另一台配对过的设备上调用：那台机器上的库，不含对外发消息、交办、唤醒这类的工具；调用在对方记成一条运行（omem peer list 看设备）")
  .option("--spaces <ids>", "远程或 --peer 时只开放这些空间（逗号分隔）")
  .option("--session <name>", "远程或 --peer 时的会话名（对方一个会话一条运行；默认本机名加当天日期，也可用环境变量 OMEM_SESSION）")
  .option("--agent <name>", "远程或 --peer 时在对方运行记录里登记的 Agent 名（如 claude-code；也可用环境变量 OMEM_AGENT）")
  .option("--model <id>", "远程或 --peer 时登记的模型（也可用 OMEM_MODEL）")
  .option("--effort <level>", "远程或 --peer 时登记的推理强度（也可用 OMEM_EFFORT）")
  .action(async (name: string | undefined, rest: string[], o: { file?: string; readOnly?: boolean; space?: string; url?: string; remote?: string; peer?: string; spaces?: string; session?: string; agent?: string; model?: string; effort?: string }) => {
    const call = !name || name === "help" ? { tool: "omem_help", args: { topic: rest.join(",") || undefined } } : { tool: name, args: toolArgs(rest, o.file) };
    const remote = o.peer ? null : resolveRemote(o);
    let r: { text: string; isError: boolean };
    if (o.peer) {
      const { nodeId } = await import("./core/peers.ts");
      r = await (await peerToolBackend({ ...o, peer: o.peer }, `cli-${nodeId(open())}-${today()}`)).call(call.tool, call.args);
    } else if (remote) r = await remoteToolBackend(remote, clientInfo(o, `cli-${clientName()}-${today()}`)).call(call.tool, call.args);
    else r = await callTool(externalToolContext(o), call.tool, call.args);
    (r.isError ? process.stderr : process.stdout).write(r.text.endsWith("\n") ? r.text : r.text + "\n");
    if (r.isError) process.exitCode = 1;
  });

program
  .command("sync")
  .description("同步所有关联目录的空间")
  .action(async () => {
    const app = open();
    await loadImportFormats(app);
    for (const s of listSpaces(app))
      if (s.rootPath) {
        const { syncSubmodules } = await import("./agents/jobs.ts");
        const sub = await syncSubmodules(app, s.id, (t) => console.log(`${s.id}: ${t}`));
        const r = await syncDirectorySpace(app, s.id);
        console.log(`${s.id}: 新增 ${r.created}，更新 ${r.updated}，移除 ${r.removed}${sub ? `；子模块 ${sub.ready}/${sub.total} 已检出` : ""}`);
      }
  });

program
  .command("hook <agent> [payload]")
  .description("记录编码 Agent 的会话：claude（Stop 钩子，从标准输入读 JSON）或 codex（notify，JSON 作为参数）")
  .action(async (agent, payload) => {
    const { captureClaudeHook, captureCodexNotify } = await import("./hooks.ts");
    const app = open();
    try {
      if (agent === "claude") captureClaudeHook(app, JSON.parse(readFileSync(0, "utf8") || "{}"));
      else if (agent === "codex") captureCodexNotify(app, JSON.parse(payload ?? "{}"));
      else throw new Error("agent 只能是 claude 或 codex");
    } catch (e) {
      // Hooks must never break the agent that calls them.
      console.error(`[omem hook] ${(e as Error).message}`);
    }
  });

program
  .command("setup [component]")
  .description("设置向导：Agent、向量模型、重排模型、文档解析、渠道、会话、定时任务。也可直接 setup embeddings | rerank | documents | desktop | ffmpeg | shell-gate")
  .option("--model <id-or-dir>", "embeddings：模型 id、本地目录，或 bge-small-zh / bge-base-zh / bge-m3（经 osdk 下载）；rerank：模型 id 或本地目录（默认经 osdk 下载 bge-reranker-v2-m3）")
  .option("--confirm-rebuild <token>", "embeddings：确认上一次预览的索引重建")
  .option("--no-osdk", "不经 osdk，直接从 Hugging Face 下载")
  .option("--threads <n>", "rerank：onnxruntime 线程数，0 = 全部核")
  .option("--off", "rerank：关闭重排")
  .option("--concurrency <n>", "ffmpeg：同时压缩几个文件")
  .option("--auto <mode>", "ffmpeg：新下载的附件自动压缩，lossy | lossless | off")
  .option("--check", "shell-gate：只检查启动文件；database：检查驱动、连接和表结构版本")
  .option("--install-driver", "database：安装/更新 PostgreSQL 可选驱动依赖，不提问")
  .option("--backend <backend>", "database：sqlite | postgres")
  .option("--init", "database：在空的 PostgreSQL 库里装 omem 的表（基线），记下结构版本")
  .option("--migrate", "database：把 PostgreSQL 库的表结构升级到这一版 omem 需要的版本")
  .option("--import-sqlite [file]", "database：把 SQLite 库（默认数据目录的 omem.db）搬进刚 --init 的 PostgreSQL 库并核对；中断后再运行接着搬")
  .option("--restart", "database：和 --import-sqlite 一起用，清掉上次没搬完的内容从头搬")
  .option("--switch", "database：和 --import-sqlite 一起用，核对通过后把 database.backend 改成 postgres")
  .option("--remove", "shell-gate：从启动文件里删掉 omem 写的那段")
  .action(async (component: string | undefined, o) => {
    const { saveConfig, loadConfig } = await import("./core/config.ts");
    const setup = await import("./setup.ts");
    if (component === "database") {
      // Without opening the service's database: it may be the PostgreSQL database this sets up.
      const dir = home(), config = loadConfig(dir);
      const ready = await setup.setupDatabaseSection(config, dir, o);
      if (!o.check || o.installDriver || o.backend) saveConfig(config, dir);
      if (o.check && !ready) process.exitCode = 1;
      return;
    }
    const app = open();
    if (!component) {
      try {
        await setup.setupInteractive(app);
      } catch (e) {
        if ((e as Error).name === "ExitPromptError") return console.error("\n已退出，未保存的部分没有改动。");
        throw e;
      }
      return;
    }
    if (component === "embeddings") {
      const { embedPending, embedPendingMemories, embedPendingAsks } = await import("./search/embeddings.ts");
      const named = setup.EMBEDDINGS.find((e) => e.id === (o.model ?? "bge-small-zh"));
      let model = o.model ?? named!.repo;
      if (named) model = o.osdk !== false && setup.osdkAvailable() ? setup.osdkEmbedding(named) : named.repo;
      const embeddings = { ...app.config.embeddings, provider: "local" as const, model, family: named?.id === "bge-m3" ? "bge-m3" as const : named ? "bge-zh" as const : undefined };
      const { modelChange, replaceIndex } = await import("./search/embedding-index.ts");
      const change = modelChange(app, { ...app.config, embeddings });
      if (change && o.confirmRebuild !== change.token)
        return console.log(`将清除 ${change.clear} 个向量、重算 ${change.rebuild} 条。确认后用相同参数加 --confirm-rebuild ${change.token} 再运行。`);
      if (change) replaceIndex(app, change.to);
      app.config.embeddings = embeddings;
      let n = 0;
      for (let k = await embedPending(app, 64); k; k = await embedPending(app, 64)) {
        n += k;
        process.stderr.write(`\r已生成 ${n} 个片段的向量…`);
      }
      while (await embedPendingMemories(app, 64)) {}
      while (await embedPendingAsks(app, 64)) {}
      saveConfig(app.config, app.home);
      console.log(`\n向量检索已开启（${model}）。之后新增的材料由服务在后台补齐向量。`);
      return;
    }
    if (component === "rerank") {
      // Non-interactive: --off turns it off; otherwise the model comes from osdk (or --model / the hub) and reranking is on.
      if (o.off) {
        app.config.rerank.enabled = false;
        saveConfig(app.config, app.home);
        return console.log("重排已关闭。");
      }
      const model = o.model ?? (o.osdk !== false && setup.osdkAvailable() ? setup.osdkReranker() : setup.RERANKER.repo);
      if (o.threads !== undefined) {
        const n = Number(o.threads);
        if (!Number.isInteger(n) || n < 0 || n > 256) throw new Error("--threads 要是 0 到 256 的整数（0 = 全部核）");
        app.config.rerank.threads = n;
      }
      app.config.rerank = { ...app.config.rerank, enabled: true, model };
      saveConfig(app.config, app.home);
      console.log(`重排已开启（${model}${app.config.rerank.threads ? `，${app.config.rerank.threads} 线程` : ""}）。下一次检索生效，不用重启服务。`);
      return;
    }
    if (component === "documents" || component === "document-models") {
      if (!setup.osdkAvailable()) throw new Error("需要 osdk 来下载 Docling 模型；或运行 omem setup 选择 pdftotext / pandoc。");
      app.config.documents.doclingArtifacts = setup.prepareDoclingModels(app.home);
      app.config.documents.engines = ["docling", "pdftotext", "pandoc"];
      saveConfig(app.config, app.home);
      console.log(`Docling 模型已就绪：${app.config.documents.doclingArtifacts}`);
      return;
    }
    if (component === "desktop") {
      // Non-interactive: install or update ai-auto-desktop, then the read-only environment check.
      if (!setup.installDesktop()) throw new Error("没有装好 ai-auto-desktop");
      console.log(setup.desktopStateLine());
      const probe = setup.probeDesktop();
      if (probe) console.log([`环境检查：${probe.line}`, ...probe.notes.map((n) => `  · ${n}`)].join("\n"));
      return;
    }
    if (component === "shell-gate") {
      // Agent shells (bash -lc / zsh -lc …) re-read the owner's startup files; keep omem's command wrappers first there.
      if (process.platform === "win32") return console.log("Windows 不需要：命令垫片按 PATH 生效，没有登录 shell 的启动文件。");
      const { applyShellGate, gateFiles, probeShellGate } = await import("./agents/shell-gate.ts");
      const { gatePaths } = await import("./agents/command-gate.ts");
      const { homedir } = await import("node:os");
      const files = gateFiles(homedir());
      if (!files.length) return console.log("这台机器上没有找到 bash 或 zsh。");
      const word = { added: "已加上", updated: "已更新", unchanged: "已经有了", removed: "已删掉", absent: "没有这段" } as const;
      if (!o.check) for (const c of applyShellGate(homedir(), !o.remove, files)) console.log(`${word[c.action]}  ${c.file.replace(homedir(), "~")}（${c.why}）`);
      if (o.remove) return;
      const probes = probeShellGate(gatePaths(app.home).guarded, files);
      for (const p of probes) console.log(`${p.ok ? "✓" : "✗"} ${p.shell} ${p.mode}：PATH 第一项 ${p.first ? p.first.replace(homedir(), "~") : "（没读到）"}`);
      if (probes.some((p) => !p.ok)) {
        process.exitCode = 1;
        console.log(o.check ? "有 shell 会绕过 omem 的命令规则和录像。运行 omem setup shell-gate 写入启动文件。" : "写入后仍有 shell 没把 omem 的命令垫片放在最前：检查对应启动文件末尾是否还有别的 PATH 改动。");
      } else console.log("Agent 起的 bash、zsh 都会先找到 omem 的命令垫片。普通终端不受影响。");
      return;
    }
    if (component === "ffmpeg") {
      // Non-interactive: install ffmpeg through osdk for compressing stored media (settings → 占用).
      if (!setup.installFfmpeg()) throw new Error("没有装好 ffmpeg");
      console.log(setup.ffmpegStateLine());
      const media = app.config.media;
      if (o.concurrency) {
        const n = Number(o.concurrency);
        if (!Number.isInteger(n) || n < 1 || n > 64) throw new Error("--concurrency 要是 1 到 64 的整数");
        media.concurrency = n;
      }
      if (o.auto) {
        if (!["lossy", "lossless", "off"].includes(o.auto)) throw new Error("--auto 只能是 lossy、lossless 或 off");
        media.auto.enabled = o.auto !== "off";
        if (o.auto !== "off") media.auto.mode = o.auto;
      }
      if (o.concurrency || o.auto) saveConfig(app.config, app.home);
      console.log(`同时压缩 ${media.concurrency} 个；新下载的附件${media.auto.enabled ? `自动${media.auto.mode === "lossy" ? "有损" : "无损"}压缩（${media.auto.deleteOriginals ? "删除" : "保留"}原文件）` : "不自动压缩"}`);
      return;
    }
    throw new Error("用法：omem setup（交互式）| omem setup embeddings [--model …] | omem setup rerank [--model …] [--threads n] [--off] | omem setup documents | omem setup desktop | omem setup ffmpeg | omem setup shell-gate [--check] [--remove]");
  });

program.addCommand(memoriesCommand);

program
  .command("import-v1 <db>")
  .description("从 v1 的 omem.db 导入材料、有效记忆和未完成事项（只读旧库）")
  .option("-s, --space <id>", "导入到哪个空间", "personal")
  .option("--dry-run", "只统计不写入")
  .action(async (db, o) => {
    const { importV1 } = await import("./migrate-v1.ts");
    console.log(importV1(open(), db, { spaceId: o.space, dryRun: o.dryRun }));
  });

program
  .command("run <runId>")
  .description("查看一次运行")
  .option("--cancel-login-wait", "撤销这次已停止运行的凭据续跑，不影响同账号的其他会话")
  .action(async (id, o) => {
    const app = open();
    try {
      const r = getRun(app, id);
      if (!o.cancelLoginWait) return console.log(JSON.stringify(r, null, 2));
      if (r.status === "running" || r.status === "queued") throw new Error("先停止运行，再撤销登录等待。");
      const { cancelCredentialWaits } = await import("./agents/credential-wait.ts");
      console.log(JSON.stringify({ run: id, status: r.status, removed: cancelCredentialWaits(app, id) }));
    } finally { app.db.close(); }
  });

void scheduleSpaceSync;
program.parseAsync().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
