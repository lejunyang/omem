import { modulePeerCommands, peerDiagnostics } from "./peer-commands.ts";
import { onModuleSync } from "../modules/sync.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { unpackWorkCommand, workCommands, type WorkCaller } from "../../context/work/peer-work.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, dbBackend, exec, one, tx } from "../../core/db.ts";
import { sqliteReadOnlyQuery } from "../db/sqlite-file.ts";
import { codeVersion, listPeers, nodeId } from "./peers.ts";
import { listSchedules, nextRuns, triggerSchedule, upsertSchedule } from "../runs/scheduler.ts";
import { REPLAY_AXES, roleNames } from "../../core/config.ts";
import { desktopControl } from "../../core/tools.ts";
import { HttpError } from "../../core/util.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { memoryHistory, memoryNow } from "../base/diagnostics/memory-watch.ts";
import { loopStats, timed } from "../base/diagnostics/loop-monitor.ts";
import { vectorIndex } from "../../context/search/vectors/vectors.ts";
import { searchLatency } from "../../context/search/trace.ts";
import { readProcessStats } from "../../context/search/read-process.ts";
import { spawnerStats } from "../runs/spawner.ts";
import { insights, insightFilters } from "../../loops/insights/insights.ts";
import { toolLatencyCached } from "./tool-latency.ts";
import { tail, sh, restartSoon } from "./maintenance.ts";
import { askDeployReset, rewrittenUpstream, runUpgrade, type Rewritten } from "./deploy-reset.ts";

export { SLOW_TOOL_MS, toolLatency } from "./tool-latency.ts";
export { sh, publicNpmRegistry } from "./maintenance.ts";

/**
 * What another device may ask this instance to do (`POST /api/peer/exec`, owner only):
 * a fixed list of diagnostic and maintenance commands with checked arguments — no
 * shell. Enough to verify behaviour on the machine that runs capture (read lark-cli
 * output, look at runs and logs, query the database read-only, trigger a capture) and to
 * deploy a fix (git pull, install, build, restart).
 */

const packageRoot = async () => (await import("../../setup.ts")).packageRoot();

/** origin's history was rewritten under the checkout: the owner decides on a card whether to reset (deploy-reset.ts). */
function waitForReset(app: App, root: string, d: Rewritten, upgrade?: { restart: boolean; global: boolean }) {
  const ask = askDeployReset(app, root, d, upgrade);
  return { ok: false, askId: ask.id, output: `origin/${d.branch} 的历史被改写过，这台的检出没法快进。已发卡片请本人确认是否重置到 origin/${d.branch}${upgrade ? "，确认后接着更新" : ""}。` };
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
  const [version, memory, eventLoop, counts, tools, schedules, recentFailures, accounts, replay, health, commandGate, conformance, diagnostics] = await Promise.all([
    part("版本", async () => codeVersion(await root)),
    // RSS minus V8 heap and buffers is native memory (the local embedding model's arena, SQLite).
    // spawner: the helper that starts short commands (core/spawner.ts): its pid, commands run, crashes.
    part("内存", () => ({ now: memoryNow(), vectorIndex: vectorIndex().stats(), searchProcess: readProcessStats(app), spawner: spawnerStats(), history: memoryHistory() })),
    // Main-thread stalls and the synchronous steps behind them (core/loop-monitor.ts).
    // With how often the source trees were built whole and how often a change was patched in (sources/catalog.ts).
    part("事件循环", () => import("../../context/sources/catalog.ts").then((m) => ({ ...loopStats(), catalog: m.catalogStats() }))),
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
    // Members' own AI accounts need bubblewrap on Linux (agents/sandbox.ts); without it they borrow the owner's.
    part("成员账号隔离", () => import("../agent/accounts/accounts.ts").then((m) => m.isolationStatus(app))),
    // Nightly replay (agents/replay.ts): on or off, the judge, the last night; details with `replays`.
    part("夜间重放", () => import("../../loops/improve/replay.ts").then((m) => { const s = m.replayStatus(app); return { enabled: s.enabled, judge: s.judge, notice: s.notice, last: s.last, pendingEffects: s.pendingEffects }; })),
    // The hourly health numbers and open alerts (core/health.ts): the same as the data page's 服务状态.
    part("服务状态", () => import("../base/diagnostics/health.ts").then((m) => { const r = m.healthReport(app); return { status: r.status, alerts: r.alerts, lastHours: r.hours.slice(-3), sources: r.sources.slice(0, 5), searchStages: r.searchStages.slice(0, 5) }; })),
    part("命令拦截", () => import("../agent/commands/command-gate-watch.ts").then(m => m.commandGateCheck(app))),
    // The sandbox conformance matrix's last result in one line (agents/sandbox-conformance.ts); each check is in `conformance` of GET /api/security/sandbox.
    part("沙箱兼容矩阵", () => import("../agent/sandbox/sandbox-conformance.ts").then(m => m.conformanceSummary(app))),
    Promise.all([...peerDiagnostics].map(async ([name, d]) => [name, await part(d.label, () => d.run(app))] as const)),
  ]);
  const diagnosticParts = Object.fromEntries(diagnostics);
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
    ...diagnosticParts,
    lark: diagnosticParts.lark,
    // Optional local tools; aad is desktop and browser control (skill desktop-control).
    tools: await part("本机工具", () => ({ aad: desktopControl.status() })),
    agentAccounts: accounts,
    agents: { default: app.config.agents.default ?? null, roles: app.config.agents.roles, review: app.config.memory.review, compare: app.config.memory.compare },
    replay,
    peers: listPeers(app).map((p) => ({ id: p.id, url: p.url, via: p.via ?? null })),
  };
}

const id = z.string().regex(/^[\w-]{1,80}$/);

export type Command = { description: string; schema: z.ZodTypeAny; run: (app: App, args: any, caller?: WorkCaller) => Promise<unknown> | unknown };

export const peerCommands: Record<string, Command> = {
  ...workCommands,
  decisions: {
    description: "决策场景的门槛和结果统计（不含材料正文）",
    schema: z.object({ days: z.number().int().min(1).max(90).default(30) }).strict(),
    run: async (app, args) => (await import("../asks/decision-log.ts")).decisionReport(app, args),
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
      const { qualityOverview, recentAudits } = await import("../../context/sources/quality/audit.ts");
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
      const { notifyHost, pushesToOwner } = await import("../asks/notify.ts");
      const pushed = pushesToOwner(app);
      if (pushed) notifyHost(app, { title: `${a.title}（${a.from} 上的备份）`, body: a.body, tone: "warning" });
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
  connections: {
    description: "每个人连接的应用（飞书等）：状态、授到的功能和在 omem 里关掉的、令牌和刷新令牌何时到期、最近的错误（不含令牌）；check 给一个用户 id 时取一次能用的令牌（快到期就刷新，和成员用到时一样）并向平台确认它是谁，返回刷新前后的到期时间",
    schema: z.object({ check: z.string().regex(/^[\w-]{1,64}$/).optional(), provider: z.string().regex(/^[a-z][\w-]{0,31}$/).default("lark") }),
    run: async (app, a) => {
      const { findConnection, listConnections, connectionSecrets } = await import("../identity/vault.ts");
      const { accessToken, featuresOff, usableFeatures } = await import("../identity/connections/connections.ts");
      const { grantedFeatures } = await import("../identity/features.ts");
      const { loginProvider } = await import("../identity/connections/providers.ts");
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
  "doubao-status": {
    description: "豆包 OpenAPI：各飞书应用的豆包权限与本机授权状态",
    schema: z.object({}),
    run: async (app) => (await import("../../adapters/backends/doubao/doubao.ts")).doubaoStatus(app.home, app.config),
  },
  "doubao-login": {
    description: "豆包 OpenAPI：以本人身份发起授权（返回设备码链接，在飞书里打开确认；授权在后台完成后通知）",
    schema: z.object({ app: z.string().regex(/^cli_[A-Za-z0-9]+$/).optional() }),
    run: async (app, a) => {
      const { authorizeDoubao, doubaoApps } = await import("../../adapters/backends/doubao/doubao.ts");
      const apps = await doubaoApps(app.home, app.config);
      const target = a.app ? apps.find((x) => x.appId === a.app) : apps[0];
      if (!target) throw new HttpError(400, "omem 没有这个飞书应用的 App Secret");
      return await new Promise((resolve) => {
        authorizeDoubao(app.home, target, (url, userCode, expiresIn) => resolve({ appId: target.appId, url, userCode, expiresInMinutes: Math.round(expiresIn / 60) }))
          .then(async () => {
            const { notifyHost } = await import("../asks/notify.ts");
            notifyHost(app, { title: "豆包已授权", body: `应用 ${target.name ?? target.appId} 的豆包授权已保存，可以把后端设为 doubao` });
          })
          .catch((e) => resolve({ error: (e as Error).message }));
      });
    },
  },
  "wiki-restore-aliases": {
    description: "找回 Wiki 页面丢掉的旧路径：移动过的页面被重写后旧路径不再能打开，从知识库的 Git 历史里补回（现有页面占着的路径不补）；默认只列出（dryRun），dryRun: false 才写回",
    schema: z.object({ space: z.string().min(1).max(64), dryRun: z.boolean().default(true) }),
    run: async (app, a) => (await import("../../context/wiki/store.ts")).restoreAliases(app, a.space, { dryRun: a.dryRun }),
  },
  "sources-merge-duplicates": {
    description: "合并同一篇飞书文档的 /docx/ 与 /wiki/ 两份材料（同一空间）：默认只列出（dryRun），dryRun: false 才合并；docx 那份变成别名，标注、关注程度和引用移到知识库那份，旧 id 的引用照常可读",
    schema: z.object({ space: z.string().max(64).optional(), dryRun: z.boolean().default(true), limit: z.number().int().min(1).max(10_000).optional() }),
    run: async (app, a) => (await import("../../context/sources/links/duplicates.ts")).mergeDuplicateDocs(app, a),
  },
  "digest-status": {
    description: "存量整理任务的进度（分级 / 精读，每个任务做了多少、当前批次）",
    schema: z.object({ all: z.boolean().default(false) }),
    run: async (app, a, caller) => {
      const d = await import("../../context/memory/digest.ts");
      return d.digestStatusText(app, d.digestsFor(app, caller?.user ?? hostAccount(app).userId, { all: a.all }));
    },
  },
  "source-levels": {
    description: "材料按关注程度（重点 / 一般 / 仅检索 / 忽略）的数量，space 可限定空间",
    schema: z.object({ space: z.string().max(200).optional() }),
    run: async (app, a) => (await import("../../context/sources/intake/attention.ts")).levelCounts(app, null, a.space),
  },
  "wiki-coverage": {
    description: "各空间重点文档已有多少份被 Wiki 引用（只读）",
    schema: z.object({}),
    run: async (app, _args, caller) => {
      const { coverageFor } = await import("../../context/wiki/coverage.ts");
      const { listSpaces } = await import("../../core/spaces.ts");
      const userId = caller?.user ?? hostAccount(app).userId;
      return listSpaces(app).flatMap(s => {
        const reader = coverageFor(app, s.id, userId);
        return reader ? [{ spaceId: s.id, name: s.name, ...reader.totals() }] : [];
      });
    },
  },
  "memories-stats": {
    description: "按模型的记忆质量统计",
    schema: z.object({ days: z.number().int().min(1).max(365).default(30) }),
    run: async (app, a) => (await import("../../context/memory/quality.ts")).memoryQualityStats(app, a.days),
  },
  rejections: {
    description: "最近被写入检查拒绝的记忆",
    schema: z.object({ limit: z.number().int().min(1).max(200).default(30) }),
    run: async (app, a) => (await import("../../context/memory/quality.ts")).recentRejections(app, a.limit),
  },
  runs: {
    description: "最近的运行",
    schema: z.object({ kind: z.string().max(40).optional(), status: z.string().max(20).optional(), limit: z.number().int().min(1).max(200).default(30) }),
    run: async (app, a) => (await import("../agent/run/runs.ts")).listRuns(app, { kind: a.kind, status: a.status, limit: a.limit, includeQuiet: true }),
  },
  run: {
    description: "一次运行的详情和最后的事件",
    schema: z.object({ id, events: z.number().int().min(0).max(500).default(60) }),
    run: async (app, a) => {
      const m = await import("../agent/run/runs.ts");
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
      const m = await import("../../loops/improve/replay.ts");
      return { status: m.replayStatus(app), replays: m.listReplays(app, { limit: a.limit }) };
    },
  },
  "replay-run": {
    description: "立即排一次夜间复盘：不带参数按选题规则挑 replay.max 题；run_id 复盘那一次运行（问答或档案运行），axis 指定轴（R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1）。没给 replay-judge 选模型时不运行并返回原因",
    schema: z.object({ run_id: z.string().regex(/^r[0-9a-z]{6,40}$/).optional(), axis: z.enum(REPLAY_AXES).optional() }),
    run: async (app, a, caller) => (await import("../../loops/improve/replay.ts")).scheduleReplays(app, { runId: a.run_id, axis: a.axis }, caller?.user ?? hostAccount(app).userId),
  },
  agents: {
    description: "这台机器上的 AI 后端：命令、是否装好、ACP 适配器（npm 包）的已装版本、配置的模型和强度、缓存的探测结果（不启动 Agent）",
    schema: z.object({}),
    run: async (app) => (await import("./peer-inspect.ts")).agentsReport(app),
  },
  "agent-upgrade": {
    description: "更新：把一个已经装好的 ACP 适配器（目录里有 npm 包的后端，如 codex、claude）升级到 npm 上的最新版，从 ACP 注册表下载或用 npx / uvx 添加的后端升到注册表上的版本：osdk 管着的那一份用 osdk use -g npm:<包>，其余用 npm i -g <包>@latest（从 osdk.toml 的 [registries.npm] 那个公开源装，不受这台机器 .npmrc 的影响，装进命令实际所在的 npm 前缀）；给 version（如 2.7.0）时装这个版本，并且这一次不受这台机器 npm 的发布时长下限限制；等装完才返回（和设置页共用一个后台任务，已经在装时报 409），版本变了就重新检测模型；新会话起生效",
    schema: z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/), version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/).optional() }),
    // A company mirror may lag behind: src/kernel/agent/backends/adapter.ts installs from the public registry, into the prefix in use, then probes again.
    run: async (app, a) => {
      const m = await import("../agent/backends/adapter.ts");
      await (await import("../agent/backends/registry-update.ts")).upgradeBackend(app, a.id, a.version);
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
    run: async (app) => (await import("../../adapters/remote/ide/ide-web.ts")).ideWebReport(app),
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
    run: async (app, a) => {
      const root = await packageRoot();
      if (a.action === "pull") {
        const d = await rewrittenUpstream(root);
        if (d) return waitForReset(app, root, d);
      }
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
    description: "部署：scripts/upgrade.ts（git pull --ff-only、pnpm install、构建），然后重启服务；origin 的历史被改写过时先发卡片请本人确认是否重置检出",
    schema: z.object({ restart: z.boolean().default(true), global: z.boolean().default(false) }),
    run: async (app, a) => {
      const root = await packageRoot();
      if (!existsSync(join(root, "scripts", "upgrade.ts"))) throw new HttpError(400, "这台机器上的 omem 不是源码仓库（没有 scripts/upgrade.ts），不能远程更新");
      const d = await rewrittenUpstream(root);
      if (d) return waitForReset(app, root, d, a);
      return runUpgrade(app, root, a);
    },
  },
  syncSpace: {
    description: "立即同步一个关联目录的空间（会先拉取 omem 克隆仓库的子模块，可能很久）",
    schema: z.object({ space: z.string() }),
    run: async (app, a, caller) => {
      const { scheduleSpaceSync } = await import("../agent/jobs.ts");
      const { getSpace } = await import("../../core/spaces.ts");
      const s = getSpace(app, a.space);
      if (!s.rootPath) throw new HttpError(400, "这个空间没有关联目录");
      const run = scheduleSpaceSync(app, s.id, caller?.user ?? hostAccount(app).userId);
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

const coreCommands = new Set(Object.keys(peerCommands));
onModuleSync(() => {
  for (const name of Object.keys(peerCommands)) if (!coreCommands.has(name)) delete peerCommands[name];
  for (const [name, command] of Object.entries(modulePeerCommands)) {
    if (coreCommands.has(name)) throw new Error(`多设备命令重复：${name}`);
    peerCommands[name] = command;
  }
});

export async function runPeerCommand(app: App, name: string, args: unknown, caller?: WorkCaller) {
  const c = peerCommands[name];
  if (!c) throw new HttpError(400, `没有命令 ${name}。可用：${Object.keys(peerCommands).join(", ")}`);
  if (Object.hasOwn(workCommands, name)) ({args,caller} = unpackWorkCommand(app,name,args,caller));
  const parsed = c.schema.safeParse(args ?? {});
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return c.run(app, parsed.data, caller);
}
