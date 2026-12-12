import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { unpackWorkCommand, workCommands, type WorkCaller } from "../agents/peer-work.ts";
import { z } from "zod";
import type { App } from "./app.ts";
import { all, dbBackend, exec, one, tx } from "./db.ts";
import { sqliteReadOnlyQuery } from "./sqlite-file.ts";
import { codeVersion, listPeers, nodeId } from "./peers.ts";
import { listSchedules, nextRuns, triggerSchedule, upsertSchedule } from "./scheduler.ts";
import { REPLAY_AXES, roleNames } from "./config.ts";
import { desktopControl } from "./tools.ts";
import { HttpError } from "./util.ts";
import { memoryHistory, memoryNow } from "./memory-watch.ts";
import { loopStats, timed } from "./loop-monitor.ts";
import { vectorIndex } from "../search/vectors.ts";
import { searchLatency } from "../search/trace.ts";
import { readProcessStats } from "../search/read-process.ts";
import { spawnerStats } from "./spawner.ts";
import { insights, insightFilters } from "../loops/insights/insights.ts";

/**
 * What another device may ask this instance to do (`POST /api/peer/exec`, owner only):
 * a fixed list of diagnostic and maintenance commands with checked arguments — no
 * shell. Enough to verify behaviour on the machine that runs capture (read lark-cli
 * output, look at runs and logs, query the database read-only, trigger a capture) and to
 * deploy a fix (git pull, install, build, restart).
 */

const packageRoot = async () => (await import("../setup.ts")).packageRoot();

/** Above this p90 a tool call is slow enough that agents give up on omem and work around it. */
export const SLOW_TOOL_MS = 30_000;

/**
 * How long agents' tool calls took (the `ms` on completed tool events, acp.ts) in runs of the last
 * `hours`: count, p50, p90, max overall and the slowest tools by p90 (at least 5 calls each).
 */
/** toolLatency reads a day of tool events (47,000 rows, 0.3 to 1.7 s on the main thread): diag reuses it for a while. */
const TOOL_LATENCY_REUSE_MS = 10 * 60_000;
const toolLatencyCache = new WeakMap<App, { at: number; hours: number; value: ReturnType<typeof toolLatency> }>();
function toolLatencyCached(app: App) {
  const hit = toolLatencyCache.get(app);
  if (hit && Date.now() - hit.at < TOOL_LATENCY_REUSE_MS) return { ...hit.value, cachedAt: new Date(hit.at).toISOString() };
  const value = toolLatency(app);
  toolLatencyCache.set(app, { at: Date.now(), hours: 24, value });
  return value;
}

export function toolLatency(app: App, hours = 24) {
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  const name = (t: string | null) => (t ?? "?").replace(/^omem_call\s*→\s*/, "").replace(/^omem\s*·\s*/, "").replace(/^Tool:\s*omem\//, "").replace(/^mcp[._]omem[._]/, "").replace(/^mcp__\w+__/, "").split(/[\s(:：]/)[0].slice(0, 60) || "?";
  const events = all<{ run_id: string; type: string; title: string | null; ms: number }>(
    app.db,
    `select e.run_id, e.type, coalesce(json_extract(e.data, '$.name'), json_extract(e.data, '$.title')) title, json_extract(e.data, '$.ms') ms from run_events e
      where e.run_id in (select id from runs where created_at > ?) and e.type in ('tool', 'tool-call') and instr(e.data, '"ms":') > 0`,
    since,
  ).filter((r) => typeof r.ms === "number");
  // The host's completed call is authoritative; keep native file/shell tools from the same run.
  const host = new Set(events.filter((r) => r.type === "tool-call").map((r) => `${r.run_id}:${name(r.title)}`));
  const rows = events.filter((r) => r.type === "tool-call" || !host.has(`${r.run_id}:${name(r.title)}`));
  const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] : 0);
  const all_ = rows.map((r) => r.ms).sort((a, b) => a - b);
  const byTool = new Map<string, number[]>();
  // omem tools show as "omem · <name>" or "mcp__omem__<name>"; others by their title's first words.
  for (const r of rows) {
    const key = name(r.title);
    const list = byTool.get(key);
    if (list) list.push(r.ms); else byTool.set(key, [r.ms]);
  }
  const slowest = [...byTool]
    .filter(([, xs]) => xs.length >= 5)
    .map(([tool, xs]) => {
      xs.sort((a, b) => a - b);
      return { tool, n: xs.length, p90Ms: pct(xs, 0.9), maxMs: xs.at(-1)! };
    })
    .sort((a, b) => b.p90Ms - a.p90Ms)
    .slice(0, 5);
  const p90 = pct(all_, 0.9);
  return {
    hours,
    n: all_.length,
    p50Ms: pct(all_, 0.5),
    p90Ms: p90,
    maxMs: all_.at(-1) ?? 0,
    slowest,
    ...(p90 > SLOW_TOOL_MS ? { warning: `最近 ${hours} 小时工具调用的 p90 是 ${Math.round(p90 / 1000)} 秒，超过 ${SLOW_TOOL_MS / 1000} 秒：多半在排队（看 runsRunning 和存量整理），Agent 会绕开 omem 改读本地副本` } : {}),
  };
}

/** What diag says for a part it could not get: the part's name and why, never the whole answer lost. */
export type Missing = { 没拿到: string };
const PART_MS = 5000;

/**
 * One part of diag on its own: a part that throws, or (async) takes longer than `ms`, is "没拿到" with
 * the reason, and the others still come back. Each is timed by name (core/loop-monitor.ts), so a slow
 * one is named in the stall log. A synchronous part cannot be cut short; those are kept cheap.
 */
async function part<T>(name: string, fn: () => T | Promise<T>, ms = PART_MS): Promise<T | Missing> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = timed(`诊断：${name}`, fn);
    if (!(value instanceof Promise)) return value;
    return await Promise.race([value, new Promise<Missing>((resolve) => { timer = setTimeout(() => resolve({ 没拿到: `${Math.round(ms / 1000)} 秒内没有结果` }), ms); timer.unref(); })]);
  } catch (e) {
    return { 没拿到: (e as Error).message.slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

/** Health and state in one call. Each part on its own (`part`): what could not be had says so. */
export async function diag(app: App) {
  const root = packageRoot();
  const count = (sql: string) => one<{ n: number }>(app.db, sql)?.n ?? 0;
  const kv = (k: string) => one<{ value: string }>(app.db, "select value from kv where key = ?", k)?.value ?? null;
  const [version, memory, eventLoop, counts, tools, schedules, recentFailures, lark, accounts, replay, health, commandGate, conformance] = await Promise.all([
    part("版本", async () => codeVersion(await root)),
    // RSS minus V8 heap and buffers is native memory (the local embedding model's arena, SQLite).
    // spawner: the helper that starts short commands (core/spawner.ts): its pid, commands run, crashes.
    part("内存", () => ({ now: memoryNow(), vectorIndex: vectorIndex().stats(), searchProcess: readProcessStats(app), spawner: spawnerStats(), history: memoryHistory() })),
    // Main-thread stalls and the synchronous steps behind them (core/loop-monitor.ts).
    // With how often the source trees were built whole and how often a change was patched in (sources/catalog.ts).
    part("事件循环", () => import("../sources/catalog.ts").then((m) => ({ ...loopStats(), catalog: m.catalogStats() }))),
    part("计数", () => ({
      sources: count("select count(*) n from sources where deleted_at is null"),
      chatMessages: count("select count(*) n from lark_messages"),
      memories: count("select count(*) n from memories where status = 'active'"),
      memoriesPendingReview: count("select count(*) n from memories where status = 'active' and created_by = 'agent' and reviewed_at is null"),
      items: count("select count(*) n from items where status in ('open','waiting','snoozed')"),
      runsQueued: count("select count(*) n from runs where status = 'queued'"),
      runsRunning: count("select count(*) n from runs where status = 'running'"),
    })),
    part("工具耗时", () => toolLatencyCached(app)),
    part("定时任务", () => { const next = nextRuns(app); return listSchedules(app).map((s) => ({ id: s.id, enabled: s.enabled, cron: s.cron, lastRunAt: s.lastRunAt, next: next[s.id] })); }),
    part("最近失败", () => all<{ id: string; kind: string; title: string; error: string | null; finished_at: string | null }>(
      app.db,
      "select id, kind, title, error, finished_at from runs where status = 'failed' order by created_at desc limit 10",
    )),
    part("飞书", async () => ({
      enabled: app.config.lark.enabled,
      capture: { mode: app.config.lark.capture.mode, policies: app.config.lark.capture.policies, backfill: app.config.lark.capture.backfill },
      chats: count("select count(*) n from lark_cursors where chat_id not like 'thread:%'"),
      backfilling: count("select count(*) n from lark_cursors where backfill_to_ms is not null and oldest_ms > backfill_to_ms"),
      lastMentionsCheck: kv("lark_mentions_since_ms") ? new Date(Number(kv("lark_mentions_since_ms"))).toISOString() : null,
      lastHeartbeat: kv("heartbeat_at"),
      // Doc media downloads (lark-docs.ts): what runs and waits now, and the docs whose media took long lately.
      media: (await import("../channels/lark-docs.ts")).mediaDownloadState(),
      kbReading: (await import("../channels/lark-knowledge.ts")).readingNow(app),
      // Reaction feedback (lark-feedback.ts): whether the events arrive at all; samples in kv lark_reaction_samples.
      reactions: (await import("../channels/lark-feedback.ts")).reactionEventsQuiet(app),
    })),
    // Members' own AI accounts need bubblewrap on Linux (agents/sandbox.ts); without it they borrow the owner's.
    part("成员账号隔离", () => import("../agents/accounts.ts").then((m) => m.isolationStatus(app))),
    // Nightly replay (agents/replay.ts): on or off, the judge, the last night; details with `replays`.
    part("夜间重放", () => import("../agents/replay.ts").then((m) => { const s = m.replayStatus(app); return { enabled: s.enabled, judge: s.judge, notice: s.notice, last: s.last, pendingEffects: s.pendingEffects }; })),
    // The hourly health numbers and open alerts (core/health.ts): the same as the data page's 服务状态.
    part("服务状态", () => import("./health.ts").then((m) => { const r = m.healthReport(app); return { status: r.status, alerts: r.alerts, lastHours: r.hours.slice(-3), sources: r.sources.slice(0, 5), searchStages: r.searchStages.slice(0, 5) }; })),
    part("命令拦截", () => import("../agents/command-gate-watch.ts").then(m => m.commandGateCheck(app))),
    // The sandbox conformance matrix's last result in one line (agents/sandbox-conformance.ts); each check is in `conformance` of GET /api/security/sandbox.
    part("沙箱兼容矩阵", () => import("../agents/sandbox-conformance.ts").then(m => m.conformanceSummary(app))),
  ]);
  return {
    node: nodeId(app),
    // Devices compare versions as text (kernel/peers/http/routes.ts): a version that could not be read is null.
    version: typeof version === "string" ? version : null,
    runtime: { node: process.version, platform: `${process.platform}-${process.arch}`, pid: process.pid, uptimeSec: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024) },
    memory,
    searchLatency: searchLatency(app),
    eventLoop,
    health,
    commandGate,
    conformance,
    now: new Date().toISOString(),
    home: app.home,
    baseUrl: app.baseUrl,
    counts,
    toolLatency: tools,
    schedules,
    recentFailures,
    lark,
    // Optional local tools; aad is desktop and browser control (skill desktop-control).
    tools: await part("本机工具", () => ({ aad: desktopControl.status() })),
    agentAccounts: accounts,
    agents: { default: app.config.agents.default ?? null, roles: app.config.agents.roles, review: app.config.memory.review, compare: app.config.memory.compare },
    replay,
    peers: listPeers(app).map((p) => ({ id: p.id, url: p.url, via: p.via ?? null })),
  };
}

function tail(file: string, lines: number) {
  if (!existsSync(file)) return "";
  const size = statSync(file).size;
  const buf = readFileSync(file);
  const text = buf.subarray(Math.max(0, size - 2_000_000)).toString("utf8");
  return text.split("\n").slice(-lines).join("\n");
}

export function sh(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // .cmd shims (pnpm, npm) need a shell on Windows; an absolute path (node itself) must not
  // go through one, since it may contain spaces.
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, shell: process.platform === "win32" && !isAbsolute(cmd), stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    let failedToStart = false;
    const stop = () => { stopped = true; child.kill(); };
    const collect = (chunks: Buffer[], chunk: Buffer) => {
      // spawnSync's limit covers both output streams; keep the chunk that crosses it.
      if (stopped) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > 50_000_000 && !stopped) stop();
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    const timer = timeoutMs > 0 ? setTimeout(stop, timeoutMs) : undefined;
    child.on("error", () => { failedToStart = true; stopped = true; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: failedToStart ? null : code, stdout: Buffer.concat(stdout).toString("utf8").slice(-200_000), stderr: Buffer.concat(stderr).toString("utf8").slice(-50_000) });
    });
  });
}

/** The public npm registry omem installs from (osdk.toml `[registries.npm] default`); null when it is not there. */
export function publicNpmRegistry(root: string): string | null {
  try {
    const toml = readFileSync(join(root, "osdk.toml"), "utf8");
    const section = /^\[registries\.npm\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1] ?? "";
    const url = /^\s*default\s*=\s*"([^"]+)"/m.exec(section)?.[1];
    return url && /^https:\/\//.test(url) ? url : null;
  } catch {
    return null;
  }
}

/** Restart the background service a moment after replying, so the caller gets the answer. */
function restartSoon(app: App) {
  setTimeout(() => {
    // The same entry this server was started with (src/cli.ts or dist/src/cli.js).
    spawn(process.execPath, [process.argv[1], "--home", app.home, "service", "restart"], { detached: true, stdio: "ignore" }).unref();
  }, 800);
}

const id = z.string().regex(/^[\w-]{1,80}$/);
const LARK_READ = ["+chat-list", "+chat-messages-list", "+threads-messages-list", "+messages-mget", "+messages-search", "+chat-search", "+messages-read-status"] as const;

type Command = { description: string; schema: z.ZodTypeAny; run: (app: App, args: any, caller?: WorkCaller) => Promise<unknown> | unknown };

export const peerCommands: Record<string, Command> = {
  ...workCommands,
  decisions: {
    description: "决策场景的门槛和结果统计（不含材料正文）",
    schema: z.object({ days: z.number().int().min(1).max(90).default(30) }).strict(),
    run: async (app, args) => (await import("./decision-log.ts")).decisionReport(app, args),
  },
  insights: {
    description: "数据页的统计：用了多少、用在哪、质量、交付、知识和时间（只读；不含消息正文）",
    schema: insightFilters.strict(),
    run: (app, args) => insights(app, "owner", args),
  },
  quality: {
    description: "每晚抽检：各类运行的统计、加严名单、待检页数和最近 20 条结果（不含问题正文）",
    schema: z.object({}).strict(),
    run: async (app) => {
      const { qualityOverview, recentAudits } = await import("../quality/audit.ts");
      const { pipelines, flagged, waiting } = qualityOverview(app);
      return { pipelines, flagged, waiting, recent: recentAudits(app, 20).map(({ id, at, pipeline, spaceId, target, verdict, wrong, style, fixRun }) => ({ id, at, pipeline, space: spaceId, page: target, verdict, wrong, style, fixRun })) };
    },
  },
  diag: { description: "健康状态：版本、计数、定时任务、最近失败、飞书采集状态", schema: z.object({}), run: (app) => diag(app) },
  // A device of the owner's with no Feishu bot (a laptop keeping a backup) has its backup notice sent
  // from here. Only this one kind of notice, to the owner; `pushed`: whether this device reaches them.
  "backup-alert": {
    description: "另一台设备的备份没成功：在这里提醒本人（经这台的飞书机器人）",
    schema: z.object({ from: z.string().min(1).max(80), title: z.string().min(1).max(120), body: z.string().max(1500).default("") }).strict(),
    run: async (app, a) => {
      const { notify, pushesToOwner } = await import("./notify.ts");
      const pushed = pushesToOwner(app);
      if (pushed) notify(app, { title: `${a.title}（${a.from} 上的备份）`, body: a.body, tone: "warning" });
      return { pushed };
    },
  },
  logs: {
    description: "服务日志最后几行（stream=out|err）",
    schema: z.object({ lines: z.number().int().min(1).max(5000).default(200), stream: z.enum(["out", "err"]).default("out") }),
    run: (app, a) => ({ text: tail(join(app.home, "service", "logs", `omem.${a.stream}.log`), a.lines) }),
  },
  config: {
    description: "当前配置（不含密钥）",
    schema: z.object({}),
    run: (app) => ({ ...app.config, token: app.config.token ? "(已设置)" : undefined }),
  },
  "lark-auth": { description: "lark-cli 登录状态", schema: z.object({}), run: async () => (await import("../channels/lark-cli.ts")).larkCli(["auth", "status", "--json", "--verify"]) },
  "lark-chats": {
    description: "本人的飞书会话（类型、免打扰、采集方式）",
    schema: z.object({ pages: z.number().int().min(1).max(10).default(1) }),
    run: async (app, a) => {
      const m = await import("../channels/lark-personal.ts");
      return (await m.listLarkChats(app, a.pages)).map((c) => ({ ...c, policy: m.capturePolicyFor(app, c) }));
    },
  },
  "lark-captured": { description: "采集过的会话及状态", schema: z.object({}), run: async (app) => (await import("../channels/lark-personal.ts")).capturedChats(app) },
  "lark-recent-docs": {
    description: "本人最近打开的飞书文档（drive +search 的原始返回，只读，用来核对字段）",
    schema: z.object({ days: z.number().int().min(1).max(90).default(3), page_size: z.number().int().min(1).max(20).default(5) }),
    run: async (_app, a) =>
      (await import("../channels/lark-cli.ts")).larkCli(["drive", "+search", "--as", "user", "--query", "", "--opened-since", `${a.days}d`, "--sort", "open_time", "--page-size", String(a.page_size), "--format", "json"]),
  },
  "lark-raw": {
    description: "只读调用 lark-cli 的消息/会话查询，返回原始 JSON（用来核对字段）",
    schema: z.object({
      command: z.enum(LARK_READ),
      chat_id: z.string().regex(/^oc_[\w-]+$/).optional(),
      /** +chat-list lists only groups unless asked for p2p. */
      types: z.enum(["p2p", "group", "p2p,group"]).optional(),
      thread: z.string().regex(/^om[t_][\w-]+$/).optional(),
      message_ids: z.array(z.string().regex(/^om_[\w-]+$/)).max(50).optional(),
      query: z.string().max(64).optional(),
      start: z.string().max(40).optional(),
      end: z.string().max(40).optional(),
      order: z.enum(["asc", "desc"]).optional(),
      page_size: z.number().int().min(1).max(50).default(10),
      reactions: z.boolean().default(false),
    }),
    run: async (_app, a) => {
      const args = ["im", a.command];
      if (a.chat_id) args.push("--chat-id", a.chat_id);
      if (a.types && a.command === "+chat-list") args.push("--types", a.types);
      if (a.thread) args.push("--thread", a.thread);
      if (a.message_ids?.length) args.push("--message-ids", a.message_ids.join(","));
      if (a.query) args.push("--query", a.query);
      if (a.start) args.push("--start", a.start);
      if (a.end) args.push("--end", a.end);
      if (a.order) args.push("--order", a.order);
      const rawOnly = a.command === "+messages-read-status";
      if (a.command !== "+messages-mget" && !rawOnly) args.push("--page-size", String(a.page_size));
      if (!a.reactions && a.command !== "+chat-list" && a.command !== "+chat-search" && !rawOnly) args.push("--no-reactions");
      args.push("--as", "user", "--format", "json");
      return (await import("../channels/lark-cli.ts")).larkCli(args);
    },
  },
  "lark-wiki-node": {
    description: "只读查询飞书文档所属的知识库、节点和父节点；names 返回中文知识库名称和完整目录路径",
    schema: z.object({ token: z.string().min(1).max(1000), names: z.boolean().default(false) }),
    run: async (app, a) => {
      const wiki = await import("../channels/lark-wiki.ts");
      return a.names ? wiki.wikiLocation(app, a.token) : wiki.wikiNode(app, a.token);
    },
  },
  "lark-doc-raw": {
    description: "只读调用 lark-cli 的文档读取（fetch：文档内容；media / preview：下载或预览一个素材到临时目录后删除，返回输出和文件名，失败时返回错误；csv：读内嵌表格；meta：文档的最后修改时间等元数据，doc 为链接），返回原始 JSON（用来核对字段）",
    schema: z.object({
      action: z.enum(["fetch", "media", "preview", "csv", "meta"]),
      doc: z.string().url().optional(),
      token: z.string().regex(/^[A-Za-z0-9]+$/).optional(),
      type: z.enum(["media", "whiteboard"]).default("media"),
      sheet_id: z.string().regex(/^[\w-]+$/).optional(),
      max_chars: z.number().int().min(100).max(200_000).default(4000),
    }),
    run: async (_app, a) => {
      const { larkCli } = await import("../channels/lark-cli.ts");
      const clip = (v: unknown) => JSON.stringify(v).slice(0, a.max_chars);
      if (a.action === "fetch") {
        if (!a.doc || !/feishu\.cn|larksuite\.com|larkoffice\.com/.test(a.doc)) throw new Error("需要飞书文档链接 doc");
        return clip(await larkCli(["docs", "+fetch", "--doc", a.doc, "--as", "user", "--doc-format", "markdown"], 60_000));
      }
      if (a.action === "meta") {
        if (!a.doc) throw new Error("需要飞书文档链接 doc");
        const { normalizeDocUrl } = await import("../channels/lark-docs.ts");
        const d = normalizeDocUrl(a.doc);
        return clip(await larkCli(["drive", "metas", "batch_query", "--data", JSON.stringify({ request_docs: [{ doc_token: d.token, doc_type: d.type === "docs" ? "doc" : d.type }] }), "--as", "user"], 60_000));
      }
      if (!a.token) throw new Error("需要 token");
      if (a.action === "csv") {
        if (!a.sheet_id) throw new Error("需要 sheet_id");
        return clip(await larkCli(["sheets", "+csv-get", "--spreadsheet-token", a.token, "--sheet-id", a.sheet_id, "--include-row-prefix=false", "--max-chars", "4000", "--as", "user"], 60_000));
      }
      const dir = mkdtempSync(join(tmpdir(), "omem-doc-raw-"));
      try {
        const args = a.action === "preview" ? ["docs", "+media-preview", "--token", a.token] : ["docs", "+media-download", "--token", a.token, "--type", a.type];
        const out = await larkCli([...args, "--output", `./${a.token}`, "--as", "user"], 180_000, dir).catch((e) => ({ error: (e as Error).message }));
        return { output: out, files: readdirSync(dir).map((n) => ({ name: n, bytes: statSync(join(dir, n)).size })) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  "lark-whois": {
    description: "只读：一个人在 lark-cli（本人身份，id 为它的 open_id）和机器人（id 为机器人的 open_id / user_id / union_id 或 email）眼里的 id、名字和邮箱，用来核对 id 能否互通、权限是否够；id 为 om_ 开头的消息时，返回 lark-cli 按 union_id 读到的发送人和被 @ 的人",
    schema: z.object({
      id: z.string().regex(/^[\w@.+-]{1,120}$/),
      id_type: z.enum(["open_id", "union_id", "user_id", "email"]).default("open_id"),
      as: z.enum(["cli", "bot", "both"]).default("both"),
    }),
    run: async (_app, a) => {
      const out: Record<string, unknown> = {};
      const { larkCli } = await import("../channels/lark-cli.ts");
      if (a.id.startsWith("om_")) {
        const v = await larkCli(["api", "GET", `/open-apis/im/v1/messages/${a.id}`, "--params", JSON.stringify({ user_id_type: "union_id" }), "--as", "user"], 30_000).catch((e) => ({ error: (e as Error).message }));
        const item = (v as any).data?.items?.[0];
        return item ? { sender: item.sender, mentions: item.mentions } : v;
      }
      const pick = (u: any) => (u ? { name: u.name, open_id: u.open_id, union_id: u.union_id, user_id: u.user_id, email: u.email || u.enterprise_email } : null);
      if (a.as !== "bot" && a.id_type === "open_id") {
        try {
          const v = await larkCli(["contact", "+search-user", "--user-ids", a.id, "--as", "user"], 30_000);
          out.cli = v.data?.users ?? v.data;
        } catch (e) {
          out.cli = { error: (e as Error).message };
        }
      }
      if (a.as !== "cli") {
        const err = (e: unknown) => {
          const x = e as { response?: { data?: { code?: number; msg?: string } }; message: string };
          return { error: x.response?.data ? `${x.response.data.code} ${x.response.data.msg}` : x.message };
        };
        try {
          const { larkClient } = await import("../channels/lark-send.ts");
          const c = larkClient();
          if (a.id_type === "email") {
            const r = await c.contact.user.batchGetId({ data: { emails: [a.id], include_resigned: false }, params: { user_id_type: "user_id" } });
            out.botByEmail = r.code ? { error: `${r.code} ${r.msg}` } : r.data?.user_list;
          } else {
            const r = await c.contact.user.get({ path: { user_id: a.id }, params: { user_id_type: a.id_type } });
            out.bot = r.code ? { error: `${r.code} ${r.msg}` } : pick(r.data?.user);
          }
        } catch (e) {
          out[a.id_type === "email" ? "botByEmail" : "bot"] = err(e);
        }
      }
      return out;
    },
  },
  "lark-bot-permissions": {
    description: "飞书机器人缺哪些权限（含 @ 人要用的 user_id、邮箱）和事件订阅（收消息、表情反馈、会议邀请、卡片回调），返回一键申请的链接；scan: true 时在后台发起扫码补齐，返回二维码链接（在飞书里打开确认）",
    schema: z.object({ scan: z.boolean().default(false), raw: z.boolean().default(false), bot: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).default("main") }),
    run: async (app, a) => {
      const { checkLarkBots, updateLarkBotByScan, rawAppInfo } = await import("../channels/lark-bot-check.ts");
      // What Feishu itself says about the app's scopes and events, to check what the summary reads.
      if (a.raw) return rawAppInfo(app, a.bot);
      const bots = await checkLarkBots(app);
      const main = bots.find((b) => b.ref === a.bot);
      if (!main) throw new Error("还没有绑定飞书机器人");
      if (main.error && !main.name) throw new Error(main.error);
      const out: Record<string, unknown> = {
        bot: main.name,
        scopesUnknown: main.scopes.unknown,
        missing: main.scopes.missing,
        link: main.scopes.link,
        events: main.events,
        callbacks: main.callbacks,
        reactionsQuiet: main.reactionsQuiet,
        // What people connecting their own Feishu need and the app lacks (main app only).
        ...(main.members ? { members: main.members } : {}),
        ...(main.docs ? { docs: main.docs } : {}),
        others: bots.filter((b) => b.ref !== a.bot).map((b) => ({ ref: b.ref, name: b.name, error: b.error, missing: b.scopes.missing, eventsMissing: b.events.missing.map((e) => e.name) })),
      };
      if (a.scan) out.scan = await updateLarkBotByScan(app, a.bot);
      return out;
    },
  },
  connections: {
    description: "每个人连接的应用（飞书等）：状态、授到的功能和在 omem 里关掉的、令牌和刷新令牌何时到期、最近的错误（不含令牌）；check 给一个用户 id 时取一次能用的令牌（快到期就刷新，和成员用到时一样）并向平台确认它是谁，返回刷新前后的到期时间",
    schema: z.object({ check: z.string().regex(/^[\w-]{1,64}$/).optional(), provider: z.string().regex(/^[a-z][\w-]{0,31}$/).default("lark") }),
    run: async (app, a) => {
      const { findConnection, listConnections, connectionSecrets } = await import("../auth/vault.ts");
      const { accessToken, featuresOff, usableFeatures } = await import("../auth/connections.ts");
      const { grantedFeatures } = await import("../auth/features.ts");
      const { loginProvider } = await import("../auth/providers.ts");
      const view = (c: NonNullable<ReturnType<typeof findConnection>>) => ({
        user: c.userId,
        provider: c.provider,
        account: c.accountName,
        status: c.status,
        scopes: c.scopes.length,
        features: grantedFeatures(c.provider, c.scopes),
        off: featuresOff(app, c.userId, c.provider),
        usable: usableFeatures(app, c),
        background: !!connectionSecrets(app, c.id)?.refreshToken,
        expiresAt: c.expiresAt,
        refreshExpiresAt: c.refreshExpiresAt,
        lastError: c.lastError,
        updatedAt: c.updatedAt,
      });
      if (!a.check) return { connections: listConnections(app).map(view) };
      const before = findConnection(app, a.check, a.provider);
      if (!before) throw new HttpError(404, `${a.check} 没有连接 ${a.provider}`);
      const p = loginProvider(a.provider);
      let whoami: unknown = null;
      let error: string | null = null;
      try {
        const token = await accessToken(app, a.check, a.provider);
        const id = token && p?.whoami ? await p.whoami(app, { accessToken: token }) : null;
        whoami = id && { name: id.name, sameAccount: id.externalId === before.accountId || !!id.aliases?.some((x) => x.externalId === before.accountId) };
      } catch (e) {
        error = (e as Error).message;
      }
      const after = findConnection(app, a.check, a.provider)!;
      return { refreshed: after.expiresAt !== before.expiresAt, whoami, error, before: { expiresAt: before.expiresAt, refreshExpiresAt: before.refreshExpiresAt }, after: view(after) };
    },
  },
  "lark-doc-subscribe": {
    description: "让机器人订阅飞书文档的变化（文档变化规则用；返回订阅成功与否和原因）：link 订阅这一篇（文档、表格、多维表格或知识库页面）；retryFailed 立即重试之前被拒的（最多 100 篇）；都不给时列出订阅情况",
    schema: z.object({ link: z.string().url().max(500).optional(), retryFailed: z.boolean().default(false) }),
    run: async (app, a) => {
      const { docRef, docSubscriptions, retryFailedSubscriptions, subscribeDoc } = await import("../channels/lark-doc-events.ts");
      if (a.link) {
        const ref = await docRef(app, a.link);
        return { title: ref.title ?? "", token: ref.token, type: ref.type, ...(await subscribeDoc(app, ref, { link: ref.url })) };
      }
      if (a.retryFailed) return retryFailedSubscriptions(app);
      const list = docSubscriptions(app);
      return { ok: list.filter((s) => s.status === "ok"), failed: list.filter((s) => s.status === "failed").length, errors: [...new Set(list.map((s) => s.error).filter(Boolean))] };
    },
  },
  "doubao-status": {
    description: "豆包 OpenAPI：各飞书应用的豆包权限与本机授权状态",
    schema: z.object({}),
    run: async (app) => (await import("../agents/doubao.ts")).doubaoStatus(app.home, app.config),
  },
  "doubao-login": {
    description: "豆包 OpenAPI：以本人身份发起授权（返回设备码链接，在飞书里打开确认；授权在后台完成后通知）",
    schema: z.object({ app: z.string().regex(/^cli_[A-Za-z0-9]+$/).optional() }),
    run: async (app, a) => {
      const { authorizeDoubao, doubaoApps } = await import("../agents/doubao.ts");
      const apps = await doubaoApps(app.home, app.config);
      const target = a.app ? apps.find((x) => x.appId === a.app) : apps[0];
      if (!target) throw new HttpError(400, "omem 没有这个飞书应用的 App Secret");
      return await new Promise((resolve) => {
        authorizeDoubao(app.home, target, (url, userCode, expiresIn) => resolve({ appId: target.appId, url, userCode, expiresInMinutes: Math.round(expiresIn / 60) }))
          .then(async () => {
            const { notify } = await import("./notify.ts");
            notify(app, { title: "豆包已授权", body: `应用 ${target.name ?? target.appId} 的豆包授权已保存，可以把后端设为 doubao` });
          })
          .catch((e) => resolve({ error: (e as Error).message }));
      });
    },
  },
  "lark-docs-refresh": {
    description: "重新读取已保存的飞书文档（下载图片、画板等素材，导入链接的文档），在后台运行，完成后发通知；metadataOnly 只更新中文知识库和目录（同时写进知识库目录树），unchecked 只挑从没读过目录位置的文档，ids 可限于指定材料；stop: true 在当前这篇读完后停下",
    schema: z.object({ space: z.string().max(64).optional(), limit: z.number().int().min(1).max(10_000).optional(), metadataOnly: z.boolean().default(false), unchecked: z.boolean().optional(), ids: z.array(id).min(1).max(100).optional(), stop: z.boolean().optional() }),
    run: async (app, a) => {
      const { refreshInBackground } = await import("../channels/lark-docs.ts");
      return refreshInBackground(app, a);
    },
  },
  "wiki-restore-aliases": {
    description: "找回 Wiki 页面丢掉的旧路径：移动过的页面被重写后旧路径不再能打开，从知识库的 Git 历史里补回（现有页面占着的路径不补）；默认只列出（dryRun），dryRun: false 才写回",
    schema: z.object({ space: z.string().min(1).max(64), dryRun: z.boolean().default(true) }),
    run: async (app, a) => (await import("../wiki/store.ts")).restoreAliases(app, a.space, { dryRun: a.dryRun }),
  },
  "sources-merge-duplicates": {
    description: "合并同一篇飞书文档的 /docx/ 与 /wiki/ 两份材料（同一空间）：默认只列出（dryRun），dryRun: false 才合并；docx 那份变成别名，标注、关注程度和引用移到知识库那份，旧 id 的引用照常可读",
    schema: z.object({ space: z.string().max(64).optional(), dryRun: z.boolean().default(true), limit: z.number().int().min(1).max(10_000).optional() }),
    run: async (app, a) => (await import("../sources/duplicates.ts")).mergeDuplicateDocs(app, a),
  },
  "lark-kb-home": {
    description: "已归入业务空间的飞书知识库里，落在别的空间的文档（文档里的链接跟着读进了父文档的空间、最近打开的文档留在个人空间等）：默认只列出会移动、合并（目标空间已有同一篇）和不动（本人手动放的）的数量与样例（dryRun），dryRun: false 才执行；kb 只看一个知识库。id、标注和引用不变",
    schema: z.object({ kb: z.string().max(80).optional(), dryRun: z.boolean().default(true) }),
    run: async (app, a) => (await import("../sources/kb-home.ts")).rehomeKb(app, a),
  },
  "lark-kb-list": {
    description: "能看到的飞书知识库（发现过的）：状态（还没判断 / 有建议 / 先放着 / 已归入 / 不读，gone 是已看不到的）、建议的空间和理由、优先级、每晚读的进度；附发现和最近一晚读取的情况",
    schema: z.object({ status: z.enum(["new", "proposed", "later", "mapped", "ignored", "gone", "all"]).optional(), limit: z.number().int().min(1).max(2000).default(200) }),
    run: async (app, a) => {
      const k = await import("../channels/lark-knowledge.ts");
      const list = k.listKnowledgeBases(app, { status: a.status });
      return {
        ...k.knowledgeOverview(app),
        total: list.length,
        kbs: list.slice(0, a.limit).map((kb) => ({
          id: kb.id, name: kb.name, type: kb.spaceType, status: kb.status, gone: !!kb.goneAt, target: kb.targetSpace, priority: kb.priority, level: kb.level, dailyShare: kb.dailyShare, paused: kb.paused,
          proposal: kb.proposal && { action: kb.proposal.action, space: kb.proposal.space, newSpace: kb.proposal.newSpace, priority: kb.proposal.priority, level: kb.proposal.level, reason: kb.proposal.reason, at: kb.proposal.at },
          sample: kb.sample && { roots: kb.sample.rootCount, more: kb.sample.more, titles: kb.sample.roots.slice(0, 8).map((r) => r.title), error: kb.sample.error },
          progress: kb.progress,
        })),
      };
    },
  },
  "lark-kb-discover": {
    description: "立即发现能看到的飞书知识库（只读）：新出现的浅读一层目录，交给 kb-scout 提建议；在后台运行，进度和结果看 lark-kb-list",
    schema: z.object({}),
    run: async (app) => (await import("../channels/lark-knowledge.ts")).startDiscovery(app),
  },
  "lark-kb-read": {
    description: "立即从已归入空间的飞书知识库读一批（只读）：limit 篇（默认每晚的篇数），kb 只读这一个知识库；在后台运行，结果看 lark-kb-list 的 reading。读到的先存着等整理（lark-kb-digest）",
    schema: z.object({ limit: z.number().int().min(1).max(500).optional(), kb: z.string().regex(/^[\w-]{1,80}$/).optional() }),
    run: async (app, a) => {
      const k = await import("../channels/lark-knowledge.ts");
      if (a.kb && k.getKb(app, a.kb)?.status !== "mapped") throw new HttpError(409, `知识库 ${a.kb} 还没有归入空间`);
      return k.startReading(app, a);
    },
  },
  "lark-kb-digest": {
    description: "把飞书知识库里读到、还没整理的文档现在交给整理（按空间排队的 ingest 运行）：默认全部，limit 限制篇数，kb 只交这一个知识库的",
    schema: z.object({ limit: z.number().int().min(1).max(5000).optional(), kb: z.string().regex(/^[\w-]{1,80}$/).optional() }),
    run: async (app, a) => (await import("../channels/lark-knowledge.ts")).digestPending(app, a),
  },
  "lark-kb-failures": {
    description: "一个飞书知识库没读到的页面：按原因的数量和最近的若干条（标题、原因、试过几次）；retry: true 把它们重新排到队列最前，下一批读取时再试（kinds 只重试这些原因：login / permission / network / unknown / other / unsupported / gone）。不带 kb 且 retry 时重试所有已归入的知识库",
    schema: z.object({ kb: z.string().regex(/^[\w-]{1,80}$/).optional(), retry: z.boolean().default(false), kinds: z.array(z.enum(["login", "permission", "unsupported", "gone", "network", "unknown", "other"])).max(7).optional(), limit: z.number().int().min(1).max(200).default(30) }),
    run: async (app, a) => {
      const k = await import("../channels/lark-knowledge.ts");
      if (a.retry) return k.retryFailures(app, { kb: a.kb, kinds: a.kinds });
      if (!a.kb) throw new HttpError(400, "列出没读到的页面要给 kb；所有知识库的数量看 lark-kb-list 的 progress.missing");
      return k.listFailures(app, a.kb, { limit: a.limit });
    },
  },
  "lark-kb-map": {
    description: "处理一个飞书知识库（只改 omem 自己的库，读飞书仍是只读）：accept 采纳建议；map 归入已有空间（space）；create 新建空间（new_space）；ignore 不读；later 先放着；reset 重新交给 kb-scout；pause / resume 暂停或继续每晚的读取；update 改 priority / level / daily_share",
    schema: z.object({
      kb: z.string().regex(/^[\w-]{1,80}$/),
      action: z.enum(["accept", "map", "create", "ignore", "later", "reset", "pause", "resume", "update"]),
      space: z.string().max(80).optional(),
      new_space: z.object({ id: z.string(), name: z.string(), kind: z.enum(["project", "topic", "learning"]).optional(), description: z.string() }).optional(),
      priority: z.enum(["high", "normal", "low"]).optional(),
      level: z.enum(["focus", "normal", "reference"]).optional(),
      daily_share: z.number().int().min(0).max(2000).nullable().optional(),
    }),
    run: async (app, a) => {
      const k = await import("../channels/lark-knowledge.ts");
      const body = { action: a.action, space: a.space, newSpace: a.new_space, priority: a.priority, level: a.level, dailyShare: a.daily_share };
      const parsed = k.kbActionSchema.safeParse(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)));
      if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      const r = await k.kbAction(app, a.kb, parsed.data);
      const kb = "kb" in r ? r.kb : null;
      return { ...r, kb: kb && { id: kb.id, name: kb.name, status: kb.status, target: kb.targetSpace, priority: kb.priority, level: kb.level, paused: kb.paused, crawlId: kb.crawlId } };
    },
  },
  "lark-doc-import": {
    description: "立即读取一篇飞书文档成材料（含素材和链接的文档），返回结果；不交给整理，除非 ingest",
    schema: z.object({ url: z.string().url(), space: z.string().max(64).default("personal"), depth: z.number().int().min(0).max(5).optional(), force: z.boolean().default(true), ingest: z.boolean().default(false) }),
    run: async (app, a) => {
      if (!/feishu\.cn|larksuite\.com|larkoffice\.com/.test(a.url)) throw new Error("需要飞书文档链接");
      const { importLarkDocument } = await import("../channels/lark-docs.ts");
      const r = await importLarkDocument(app, a.space, a.url, { depth: a.depth, force: a.force });
      const src = one<{ title: string; text: string; meta: string }>(app.db, "select title, text, meta from sources where id = ?", r.id);
      const media = Object.values(JSON.parse(src?.meta ?? "{}").media ?? {}) as string[];
      if (a.ingest) {
        const ids = [...(r.status !== "unchanged" ? [r.id] : []), ...r.related];
        if (ids.length) (await import("../agents/jobs.ts")).scheduleIngest(app, a.space, ids, "远程导入的飞书文档");
      }
      // What still points at Feishu: file links and DocxXML media tags (local images are <img src="omem-file:…">).
      const leftover = /\]\(https?:\/\/[\w.-]+\/file\/[^)]*\)|<img\s(?![^>]*omem-file:)[^>]*>|<(?:whiteboard|source|sheet|cite|synced_reference)\s[^>]*>/g;
      return { ...r, title: src?.title, media: { downloaded: media.filter(Boolean).length, failed: media.filter((m) => !m).length }, remaining: src?.text.match(leftover)?.slice(0, 20) ?? [] };
    },
  },
  "lark-docs-status": {
    description: "飞书文档的状态：后台刷新进度、还引用飞书素材的文档数、本地素材数、读不到的链接数",
    schema: z.object({}),
    run: async (app) => (await import("../channels/lark-docs.ts")).larkDocsStatus(app),
  },
  "lark-docs-missing": {
    description: "链接里读不到的飞书文档（多半是没有权限）：retry 立即重试，ignore 不再重试（链接列表或 \"all\"），all 连已放弃的也列出",
    schema: z.object({ retry: z.boolean().default(false), ignore: z.union([z.literal("all"), z.array(z.string().url()).max(500)]).optional(), all: z.boolean().default(false) }),
    run: async (app, a) => {
      const m = await import("../channels/lark-docs.ts");
      const ignored = a.ignore ? m.ignoreMissingDocs(app, a.ignore) : 0;
      const retried = a.retry ? await m.retryMissingDocs(app, { force: true }) : null;
      return { ignored, retried, missing: m.missingDocs(app, { all: a.all }) };
    },
  },
  "lark-docs-check": {
    description: "检查飞书文档有没有更新（按上次修改后的天数到期的那些；force 全部检查），有修改的重新读并交给整理；在后台运行，进度看 lark-docs-status",
    schema: z.object({ force: z.boolean().default(false) }),
    run: async (app, a) => (await import("../channels/lark-docs.ts")).checkInBackground(app, { force: a.force }),
  },
  "lark-poll": { description: "立即采集一次飞书", schema: z.object({}), run: async (app) => (await import("../channels/lark-personal.ts")).pollLark(app) },
  backfill: {
    description: "回溯一个飞书会话的历史",
    schema: z.object({ chat_id: z.string().regex(/^oc_[\w-]+$/), days: z.number().int().min(0).max(3650), ingest: z.boolean().default(false) }),
    run: async (app, a) => {
      const m = await import("../channels/lark-personal.ts");
      const r = m.requestBackfill(app, a.chat_id, a.days, a.ingest);
      m.startBackfill(app);
      return r;
    },
  },
  "backfill-status": { description: "飞书历史回溯的总体进度（已完成、进行中、未开始、失败、速度）", schema: z.object({}), run: async (app) => (await import("../channels/lark-personal.ts")).backfillOverview(app) },
  "lark-fill-files": {
    description: "补拉已保存的飞书消息里缺的图片和附件（chat_ids 限定会话，不给则全部），在后台运行，完成后发通知；status: true 只看进度",
    schema: z.object({ chat_ids: z.array(z.string().regex(/^oc_[\w-]+$/)).max(500).optional(), status: z.boolean().default(false) }),
    run: async (app, a) => {
      const m = await import("../channels/lark-messages.ts");
      return a.status ? m.fillResourcesStatus() : m.fillResourcesInBackground(app, a.chat_ids);
    },
  },
  "digest-status": {
    description: "存量整理任务的进度（分级 / 精读，每个任务做了多少、当前批次）",
    schema: z.object({ all: z.boolean().default(false) }),
    run: async (app, a) => {
      const d = await import("../context/memory/digest.ts");
      return d.digestStatusText(app, d.listDigestJobs(app, { all: a.all }));
    },
  },
  "source-levels": {
    description: "材料按关注程度（重点 / 一般 / 仅检索 / 忽略）的数量，space 可限定空间",
    schema: z.object({ space: z.string().max(200).optional() }),
    run: async (app, a) => (await import("../sources/attention.ts")).levelCounts(app, null, a.space),
  },
  "wiki-coverage": {
    description: "各空间重点文档已有多少份被 Wiki 引用（只读）",
    schema: z.object({}),
    run: async (app) => {
      const { coverage } = await import("../wiki/coverage.ts");
      const { listSpaces } = await import("./spaces.ts");
      return listSpaces(app).map((s) => ({ spaceId: s.id, name: s.name, ...coverage(app, s.id) }));
    },
  },
  "memories-stats": {
    description: "按模型的记忆质量统计",
    schema: z.object({ days: z.number().int().min(1).max(365).default(30) }),
    run: async (app, a) => (await import("../context/memory/quality.ts")).memoryQualityStats(app, a.days),
  },
  rejections: {
    description: "最近被写入检查拒绝的记忆",
    schema: z.object({ limit: z.number().int().min(1).max(200).default(30) }),
    run: async (app, a) => (await import("../context/memory/quality.ts")).recentRejections(app, a.limit),
  },
  runs: {
    description: "最近的运行",
    schema: z.object({ kind: z.string().max(40).optional(), status: z.string().max(20).optional(), limit: z.number().int().min(1).max(200).default(30) }),
    run: async (app, a) => (await import("../agents/runs.ts")).listRuns(app, { kind: a.kind, status: a.status, limit: a.limit, includeQuiet: true }),
  },
  run: {
    description: "一次运行的详情和最后的事件",
    schema: z.object({ id, events: z.number().int().min(0).max(500).default(60) }),
    run: async (app, a) => {
      const m = await import("../agents/runs.ts");
      const events = m.runEvents(app, a.id);
      return { run: m.getRun(app, a.id), events: events.slice(-a.events) };
    },
  },
  "schedule-run": { description: "立即触发一个定时任务", schema: z.object({ id }), run: (app, a) => ({ ok: triggerSchedule(app, a.id) }) },
  "schedule-set": {
    description: "打开或关闭一个已有的定时任务（只改 enabled，时间和配置不变），返回它现在的状态",
    schema: z.object({ id, enabled: z.boolean() }),
    run: (app, a) => {
      const s = listSchedules(app).find((x) => x.id === a.id);
      if (!s) throw new Error(`没有这个定时任务：${a.id}`);
      return upsertSchedule(app, { ...s, enabled: a.enabled });
    },
  },
  replays: {
    description: "只读：夜间复盘的状态（定时是否打开、replay-judge 的模型、上次结果或没跑的原因、近 28 天胜平负和评判一致数）和最近的复盘（问题、轴、结论、检查、建议）",
    schema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    run: async (app, a) => {
      const m = await import("../agents/replay.ts");
      return { status: m.replayStatus(app), replays: m.listReplays(app, { limit: a.limit }) };
    },
  },
  "replay-run": {
    description: "立即排一次夜间复盘：不带参数按选题规则挑 replay.max 题；run_id 复盘那一次运行（问答或档案运行），axis 指定轴（R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1）。没给 replay-judge 选模型时不运行并返回原因",
    schema: z.object({ run_id: z.string().regex(/^r[0-9a-z]{6,40}$/).optional(), axis: z.enum(REPLAY_AXES).optional() }),
    run: async (app, a) => (await import("../agents/replay.ts")).scheduleReplays(app, { runId: a.run_id, axis: a.axis }),
  },
  agents: {
    description: "这台机器上的 AI 后端：命令、是否装好、ACP 适配器（npm 包）的已装版本、配置的模型和强度、缓存的探测结果（不启动 Agent）",
    schema: z.object({}),
    run: async (app) => (await import("./peer-inspect.ts")).agentsReport(app),
  },
  "agent-upgrade": {
    description: "更新：把一个已经装好的 ACP 适配器（目录里有 npm 包的后端，如 codex、claude）升级到 npm 上的最新版，从 ACP 注册表下载或用 npx / uvx 添加的后端升到注册表上的版本：osdk 管着的那一份用 osdk use -g npm:<包>，其余用 npm i -g <包>@latest（从 osdk.toml 的 [registries.npm] 那个公开源装，不受这台机器 .npmrc 的影响，装进命令实际所在的 npm 前缀）；给 version（如 2.7.0）时装这个版本，并且这一次不受这台机器 npm 的发布时长下限限制；等装完才返回（和设置页共用一个后台任务，已经在装时报 409），版本变了就重新检测模型；新会话起生效",
    schema: z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/), version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/).optional() }),
    // A company mirror may lag behind: src/agents/adapter.ts installs from the public registry, into the prefix in use, then probes again.
    run: async (app, a) => {
      const m = await import("../agents/adapter.ts");
      await (await import("../agents/registry-update.ts")).upgradeBackend(app, a.id, a.version);
      return m.waitForAdapterJob(a.id);
    },
  },
  search: {
    description: "只读：用 Agent 的 search 工具同一套检索（本人身份）查一个问题，返回命中的材料 id、标题、uri、类型、空间、分数和工具会给出的片段；space 缺省为所有空间",
    schema: z.object({ query: z.string().min(1).max(500), space: z.string().max(200).optional(), limit: z.number().int().min(1).max(30).default(12) }),
    run: async (app, a) => (await import("./peer-inspect.ts")).searchPreview(app, a),
  },
  prompt: {
    description: "只读：预览一次运行会收到的常驻说明（共同约定、角色或档案、环境、偏好与经验、技能目录）；给 task 时偏好与经验按任务取最接近的；不含工具令牌，system 最多 30000 字",
    schema: z.object({ role: z.enum(roleNames).optional(), agent: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional(), space: z.string().min(1).max(200), task: z.string().max(4000).optional() }),
    run: async (app, a) => (await import("./peer-inspect.ts")).promptPreview(app, a),
  },
  ide: {
    description: "只读：网页版 VS Code 的状态（CLI、serve-web 下载的服务端版本和提交、数据和扩展目录、已装扩展与语言包、语言和终端相关设置、服务端日志、运行中的进程；不含令牌）",
    schema: z.object({}),
    run: async (app) => (await import("../server/ide-web.ts")).ideWebReport(app),
  },
  sql: {
    description: "只读查询数据库（select / with / pragma，最多 500 行）",
    schema: z.object({ query: z.string().min(1).max(5000) }),
    run: (app, a) => {
      if (!/^\s*(select|with|pragma\s+table_info|pragma\s+index_list|explain)\b/i.test(a.query) || /;\s*\S/.test(a.query)) throw new HttpError(400, "只允许单条 select / with / pragma table_info 查询");
      if (dbBackend(app.db) === "sqlite") return sqliteReadOnlyQuery(join(app.home, "omem.db"), a.query);
      // PostgreSQL: the service's connection, inside a read-only transaction (the server refuses writes).
      return tx(app.db, () => { exec(app.db, "set transaction read only"); return all(app.db, a.query).slice(0, 500); }, { mode: "deferred" });
    },
  },
  git: {
    description: "代码仓库：status / log / pull（只快进）",
    schema: z.object({ action: z.enum(["status", "log", "pull", "fetch"]), n: z.number().int().min(1).max(50).default(10) }),
    run: async (_app, a) => {
      const root = await packageRoot();
      const args = a.action === "status" ? ["status", "-sb"] : a.action === "log" ? ["log", `-${a.n}`, "--format=%h %an %cI %s"] : a.action === "fetch" ? ["fetch", "--quiet"] : ["pull", "--ff-only"];
      return sh("git", ["-C", root, ...args], root);
    },
  },
  "library-file": {
    description: "只读查看知识库 Git（library）里的档案/技能文件，或列出目录；用来核对 Agent 学到了什么",
    schema: z.object({
      /** Relative path inside library, e.g. _agents/issue-investigator.md */
      path: z.string().max(300),
      /** Read git history for the file instead of its content. */
      log: z.boolean().default(false),
      n: z.number().int().min(1).max(50).default(10),
    }),
    run: async (app, a) => {
      if (a.path.includes("..") || isAbsolute(a.path)) throw new HttpError(400, "path 必须是 library 内的相对路径");
      const file = join(app.libraryDir, a.path);
      if (!file.startsWith(app.libraryDir)) throw new HttpError(400, "路径越界");
      if (a.log) return sh("git", ["-C", app.libraryDir, "log", `-${a.n}`, "--format=%h %an %cI %s", "--", a.path], app.libraryDir);
      const st = statSync(file, { throwIfNoEntry: false });
      if (!st) throw new HttpError(404, `library 里没有 ${a.path}`);
      if (st.isDirectory()) return readdirSync(file).sort();
      return readFileSync(file, "utf8");
    },
  },
  "library-save": {
    description: "写知识库 Git 里的档案/技能文件（只允许 _agents/<name>.md 和 _skills/<name>/ 下），自动提交。用于本人在网页之外整理 Agent 学到的内容",
    schema: z.object({
      path: z.string().max(300),
      content: z.string().max(2_000_000),
      message: z.string().max(200).default("update via peer"),
    }),
    run: async (app, a) => {
      if (a.path.includes("..") || isAbsolute(a.path)) throw new HttpError(400, "path 必须是 library 内的相对路径");
      const allowed = /^_agents\/[a-z0-9][a-z0-9-]{0,63}\.md$|^_skills\/[a-z0-9][a-z0-9-]{0,63}\/[A-Za-z0-9._/-]{1,200}$/;
      if (!allowed.test(a.path)) throw new HttpError(400, "只允许写 _agents/<名称>.md 或 _skills/<名称>/ 下的文件");
      const file = join(app.libraryDir, a.path);
      if (!file.startsWith(app.libraryDir)) throw new HttpError(400, "路径越界");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, a.content, "utf8");
      return (await sh("git", ["-C", app.libraryDir, "add", a.path], app.libraryDir)).code === 0
        ? sh("git", ["-C", app.libraryDir, "commit", "-m", `owner: ${a.message}`, "--", a.path], app.libraryDir)
        : { error: "git add failed" };
    },
  },
  update: {
    description: "部署：scripts/upgrade.ts（git pull --ff-only、pnpm install、构建），然后重启服务",
    schema: z.object({ restart: z.boolean().default(true), global: z.boolean().default(false) }),
    run: async (app, a) => {
      const root = await packageRoot();
      const script = join(root, "scripts", "upgrade.ts");
      if (!existsSync(script)) throw new HttpError(400, "这台机器上的 omem 不是源码仓库（没有 scripts/upgrade.ts），不能远程更新");
      const r = await sh(process.execPath, [script, ...(a.global ? [] : ["--no-global"])], root, 900_000);
      const tail = (r.stdout + r.stderr).split("\n").slice(-40).join("\n");
      if (r.code !== 0) return { ok: false, code: r.code, output: tail };
      if (a.restart) restartSoon(app);
      return { ok: true, output: tail, restarting: a.restart };
    },
  },
  // Re-sync a repository/directory space (checks out submodules of omem's own clones first).
  syncSpace: {
    description: "立即同步一个关联目录的空间（会先拉取 omem 克隆仓库的子模块，可能很久）",
    schema: z.object({ space: z.string() }),
    run: async (app, a) => {
      const { scheduleSpaceSync } = await import("../agents/jobs.ts");
      const { getSpace } = await import("./spaces.ts");
      const s = getSpace(app, a.space);
      if (!s.rootPath) throw new HttpError(400, "这个空间没有关联目录");
      const run = scheduleSpaceSync(app, s.id);
      return { runId: run.id, title: run.title };
    },
  },
  restart: {
    description: "重启后台服务（omem service restart）",
    schema: z.object({}),
    run: (app) => {
      restartSoon(app);
      return { restarting: true };
    },
  },
};

export async function runPeerCommand(app: App, name: string, args: unknown, caller?: WorkCaller) {
  const c = peerCommands[name];
  if (!c) throw new HttpError(400, `没有命令 ${name}。可用：${Object.keys(peerCommands).join(", ")}`);
  if (Object.hasOwn(workCommands, name)) ({args,caller} = unpackWorkCommand(app,name,args,caller));
  const parsed = c.schema.safeParse(args ?? {});
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return c.run(app, parsed.data, caller);
}
