import { scheduleAsksBackfill } from "./context/search/asks/asks-backfill.ts";
import { recordIncident, installIncidentHandlers } from "./kernel/base/diagnostics/incidents.ts";
import "./kernel/agent/jobs.ts";
// Registers the run handler, so a review queued before a restart still runs.
import "./loops/improve/outcome-review.ts";
import "./context/wiki/distill.ts";
import "./loops/improve/evals/run.ts";
import { learningTick, scheduleMemoryOrganize, scheduleMemoryReview, scheduleNoteReview, itemDigestDue, sweepItems } from "./kernel/agent/jobs.ts";
import { addRunEvent, createRun, listRuns, startWorker } from "./kernel/agent/run/runs.ts";
import { startSessionCleanup } from "./kernel/agent/session/session-cleanup.ts";
import { sweepWorktreeSpaces } from "./loops/coding/branch/worktree-index.ts";
import { App } from "./core/app.ts";
import { ensureDefaultSchedules, registerScheduleKind, restartScheduler } from "./kernel/runs/scheduler.ts";
import { hostAccount, isHostJob } from "./kernel/identity/space-jobs.ts";
import { backupOnly } from "./kernel/base/node-mode.ts";
import { useProcessZone } from "./core/util.ts";
import { runCoverage } from "./context/wiki/coverage.ts";
import { ensurePersonalSpace, listSpaces } from "./core/spaces.ts";
import { embedPending, embedPendingMemories, embedPendingAsks } from "./context/search/vectors/embeddings.ts";
import { readProcess } from "./context/search/read-process.ts";
import { startMemoryWatch } from "./kernel/base/diagnostics/memory-watch.ts";
import { mark, startLoopMonitor } from "./kernel/base/diagnostics/loop-monitor.ts";
import { startServer } from "./app/http/server.ts";
import { syncWiki } from "./context/wiki/store.ts";

registerScheduleKind("asks-backfill", (app, s) => { scheduleAsksBackfill(app, { spaceId: s.spaceId ?? undefined }); });
registerScheduleKind("wiki-coverage", (app) => { runCoverage(app, { nightly: true }); });
// These schedules use this installation's inbox, pages, connections and last-run cursors.
function queuePersonalCheck(app: App, kind: "heartbeat" | "work-state", title: string) {
  const { userId, spaceId } = hostAccount(app);
  if (["running", "queued"].some(status => listRuns(app, { kind, status, spaceId }).some(r => isHostJob(app, r)))) return;
  createRun(app, { kind, userId, spaceId, title });
}
registerScheduleKind("heartbeat", app => queuePersonalCheck(app, "heartbeat", "巡检"));
registerScheduleKind("work-state", app => queuePersonalCheck(app, "work-state", "整理工作近况与人物卡"));
registerScheduleKind("dream", (app) => {
  const { userId, spaceId } = hostAccount(app);
  return createRun(app, { kind: "dream", userId, spaceId, title: "整理记忆与页面" });
});
// Fetch, sync the repositories whose baseline moved, refresh followed branches, expire overlays (sources/code-index.ts).
registerScheduleKind("repo-sync", (app) => void import("./context/sources/code/code-index.ts").then((m) => m.repoSyncTick(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 同步代码仓库失败：${(e as Error).message}`); }));

registerScheduleKind("memory-review", (app) => scheduleMemoryReview(app));
registerScheduleKind("note-review", (app) => scheduleNoteReview(app));
registerScheduleKind("wiki-resolve", (app) => void import("./context/wiki/verify.ts").then((m) => m.resolveNightly(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 夜间处理 Wiki 未决问题失败：${(e as Error).message}`); }));
registerScheduleKind("digest", (app) => import("./context/memory/digest.ts").then((m) => m.tickDigestJobs(app)));
registerScheduleKind("memory-organize", (app) => scheduleMemoryOrganize(app));
registerScheduleKind("item-sweep", (app) => {
  void sweepItems(app).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 事项收尾失败：", e.message); });
  // Coding work the owner finished outside its page (pushed by hand, or carried on by a newer delegation).
  void import("./loops/coding/branch/code-branch.ts").then((m) => m.settleCodeWorks(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 编码收尾失败：", e.message); });
});
// What omem itself learned and changed since the last morning (insights/learning-digest.ts).
registerScheduleKind("miss-scout", app => void import("./context/wiki/distill.ts").then(async m => {
  m.queueLeads(app, true);
  await m.scheduleScout(app, Date.now(), { only: "miss-scout", force: true });
}).catch(e => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 没搜到问题的核查排队失败", e); }));
registerScheduleKind("learning-digest", (app) => void import("./loops/insights/learning-digest.ts").then((m) => m.learningDigestDue(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 学到了什么的通知失败：${(e as Error).message}`); }));
registerScheduleKind("item-digest", (app) => void itemDigestDue(app).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 事项清点失败：", e.message); }));
registerScheduleKind("profile-review", (app) => {
  const reviews = import("./context/profiles/profile-jobs.ts").then((m) => m.nightlyProfileReviews(app));
  // Proposals nobody answered for 14 days expire; a notice goes out two days before.
  void import("./loops/improve/proposals/expiry.ts").then((m) => m.expireProposals(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 档案建议过期处理失败：${(e as Error).message}`); });
  // People's own skills worth offering to the team (agents/skill-promote.ts): told once each.
  void import("./context/skills/skill-promote.ts").then((m) => m.promoteTick(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 个人技能的晋升提示失败：${(e as Error).message}`); });
  return reviews;
});
// Nightly replay, after the profile reviews (agents/replay.ts); nothing runs until replay-judge has an AI.
registerScheduleKind("replay", (app) => void import("./loops/improve/replay.ts").then((m) => m.scheduleReplays(app, {}, hostAccount(app).userId)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 夜间复盘排队失败：${(e as Error).message}`); }));
// The evaluation set's nightly collection (evals/cases.ts): no model, the questions the owner corrected or reacted badly to.
registerScheduleKind("eval-collect", (app) => void import("./loops/improve/evals/cases.ts").then((m) => m.collectNightly(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 评测集收题失败：${(e as Error).message}`); }));
// The nightly second reading of reply outcomes (agents/outcome-review.ts).
registerScheduleKind("outcome-review", (app) => void import("./loops/improve/outcome-review.ts").then((m) => m.scheduleOutcomeReview(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 复查回复结果排队失败：${(e as Error).message}`); }));
registerScheduleKind("rule", (app, s) => import("./loops/rules/engine.ts").then((m) => m.fireScheduledRule(app, String((s.config as { ruleId?: string }).ruleId))));
registerScheduleKind("learn", (app) => learningTick(app));
registerScheduleKind("activity", (app) => {
  import("./context/sources/activity.ts").then((m) => m.recordCodeActivity(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 记录代码活动失败：", e.message); });
});
registerScheduleKind("brief", (app) => {
  const { userId, spaceId } = hostAccount(app);
  return createRun(app, { kind: "brief", userId, spaceId, title: "简报" });
});
// The weekly report: the brief role on the week's material, written to a work file (agents/weekly-report.ts).
registerScheduleKind("weekly-report", (app) => void import("./loops/supervise/weekly-report.ts").then((m) => m.scheduleWeeklyReport(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 周报排队失败：${(e as Error).message}`); }));
registerScheduleKind("lark-curate", (app, s) => {
  const { userId, spaceId } = hostAccount(app);
  return createRun(app, { kind: "curate", userId, spaceId, title: "筛选值得关注的飞书群", input: { direction: (s.config as { direction?: string }).direction } });
});
// Who can see what in Feishu, so members read their chats and documents filed elsewhere (auth/lark-readers-sync.ts).
registerScheduleKind("lark-readers", (app) => void import("./adapters/channels/lark/auth/lark-readers-sync.ts").then((m) => m.syncLarkReaders(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 同步飞书的阅读范围失败：", (e as Error).message); }));
registerScheduleKind("lark-poll", (app) => {
  import("./adapters/channels/lark/lark-personal.ts").then((m) => m.pollLark(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 飞书消息采集失败：", e.message); });
  // Then the people who connected their own Feishu (src/kernel/identity/connections/connections.ts), and connections nobody used lately kept alive.
  import("./adapters/channels/lark/lark-member-capture.ts").then((m) => m.pollMembers(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 成员的飞书采集失败：", e.message); });
  import("./kernel/identity/connections/connections.ts").then((m) => m.renewConnections(app)).catch((e) => { recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 续期飞书连接失败：", e.message); });
});

// Other servers' spaces this one mirrors (core/federation.ts).
registerScheduleKind("peer-backup", (app) => {
  if (!app.config.backups.length) return;
  import("./kernel/peers/peer-backup.ts").then((m) => m.backupTick(app)).catch((e) => console.warn("[omem] 备份别的设备的数据失败：", e.message));
});

registerScheduleKind("peer-sync", (app) => {
  import("./kernel/peers/federation.ts").then((m) => m.syncAll(app)).catch((e) => console.warn("[omem] 同步其他服务的空间失败：", e.message));
});

registerScheduleKind("lark-docs-watch", (app) => {
  // The bot subscribes to a batch of captured documents first: those get their changes by event.
  void (async () => {
    const { larkBotInfo } = await import("./adapters/channels/lark/messages/lark-send.ts");
    if (larkBotInfo("main")) await (await import("./adapters/channels/lark/docs/lark-doc-events.ts")).subscribeCapturedDocs(app).catch((e) => console.warn("[omem] 订阅飞书文档变化失败：", e.message));
    (await import("./adapters/channels/lark/docs/lark-docs.ts")).checkInBackground(app);
  })().catch((e) => console.warn("[omem] 检查飞书文档更新失败：", e.message));
});

// Feishu knowledge bases (channels/lark-knowledge.ts): weekly discovery, the nightly reading and digest.
registerScheduleKind("lark-kb-discover", (app) => {
  import("./adapters/channels/lark/docs/lark-knowledge.ts")
    .then((m) => m.discoverKnowledgeBases(app, { scheduled: true }))
    .catch((e) => console.warn("[omem] 发现飞书知识库失败：", e.message));
});
// Material leaving the owner's personal space (sources/homing.ts): working files follow their item, new evidence is judged again.
registerScheduleKind("quality-audit", (app) => void import("./context/sources/quality/audit.ts").then((m) => m.scheduleAudit(app)).catch((e) => console.warn(`[omem] 抽检排队失败：${(e as Error).message}`)));
registerScheduleKind("archive-sweep", (app) => {
  import("./context/sources/intake/homing.ts").then((m) => m.startSweep(app)).catch((e) => console.warn("[omem] 个人空间归位巡检失败：", e.message));
  // Members' documents from before filing into team spaces was on (sources/member-homing.ts): a bounded batch a night.
  import("./context/sources/intake/member-homing.ts").then((m) => m.sweepMemberHoming(app)).catch((e) => console.warn("[omem] 成员文档归入团队空间的巡检失败：", e.message));
});
registerScheduleKind("review-thread-sync", app => void import("./loops/coding/review/review-sync.ts").then(m => m.refreshThreads(app)).catch(e => console.warn("[omem] 讨论同步失败", e)));
registerScheduleKind("item-provider-sync", (app) => void import("./context/items/providers.ts").then(m => m.syncItemProviders(app)).catch(e => console.warn("[omem] 事项同步失败", e)));
registerScheduleKind("platform-sync", (app) => void import("./kernel/modules/plugins/catalog/platforms.ts").then((m) => m.syncWatches(app)).catch((e) => console.warn(`[omem] 平台同步失败：${(e as Error).message}`)));
registerScheduleKind("lark-kb-read", (app) => {
  import("./adapters/channels/lark/docs/lark-knowledge.ts")
    .then((m) => m.knowledgeNightly(app))
    .catch((e) => console.warn("[omem] 读飞书知识库失败：", e.message));
});

export type BootOptions = { port?: number; host?: string; quiet?: boolean; background?: boolean };

/** Open the library, start the API, the run worker and (optionally) background schedules. */

export async function boot(home?: string, opts: BootOptions = {}) {
  const app = App.open(home);
  installIncidentHandlers(app);
  useProcessZone(app.config.timezone);
  ensurePersonalSpace(app);
  ensureDefaultSchedules(app);
  (await import("./adapters/channels/lark/docs/lark-docs.ts")).migrateMissingDocReaders(app);
  // Built-in roles copied only to attach a skill follow the source again (builtin-roles.ts).
  const { simplifyRoleCopies } = await import("./kernel/agent/prompt/builtin-roles.ts");
  for (const n of simplifyRoleCopies(app)) console.log(`[omem] 内置角色 ${n} 只多挂了技能或工具：改成叠加设置，以后跟着源码更新`);
  for (const s of listSpaces(app)) syncWiki(app, s.id);
  // Once: the old template's “还没查清” sections leave the pages for their open questions (wiki/migrate.ts).
  (await import("./context/wiki/migrate.ts")).queueMigration(app);
  // Forms that put a space's Wiki questions to the owner are no longer sent: the ones still open are closed, their
  // questions stay on their pages (wiki/questions.ts). With a Feishu bot this waits until it is up, so the cards
  // already in the chat turn into closed records saying why.
  const retireWikiForms = async () => {
    const r = (await import("./context/wiki/questions.ts")).retireQuestionAsks(app);
    if (r.asks || r.questions) console.log(`[omem] Wiki 未决问题不再发卡片问本人：关掉 ${r.asks} 张还开着的问题卡片，${r.questions} 个问题留在页面的未决问题清单里${r.restored ? `（其中 ${r.restored} 个从卡片补回）` : ""}`);
  };
  if (opts.background === false || !app.config.lark.enabled) await retireWikiForms();
  await sweepWorktreeSpaces(app);
  // Snapshots an earlier process kept for a puller (core/pull-held.ts): gigabytes nobody can ask for any more.
  (await import("./kernel/peers/pull-held.ts")).clearHeldSnapshots(app);
  {
    // repo-sync on for libraries that never ran it; overlays left from before they expired go now.
    const ci = await import("./context/sources/code/code-index.ts");
    if (ci.adoptRepoSyncDefault(app)) console.log("[omem] 打开了每小时同步代码仓库（之前关着、从没运行过）");
    void ci.expireOverlays(app).then((r) => r.dropped.length && console.log(`[omem] 清理了 ${r.dropped.length} 个过期的分支或交办索引`)).catch((e) => console.warn(`[omem] 清理分支索引失败：${(e as Error).message}`));
  }
  const { seedBuiltinSkills } = await import("./kernel/agent/prompt/specs.ts");
  const { packageRoot } = await import("./setup.ts");
  seedBuiltinSkills(app, packageRoot());
  (await import("./context/skills/rule-packs.ts")).seedBundledTaskRules(app, packageRoot());
  const { seedBuiltinFlows } = await import("./loops/flows/definitions.ts");
  seedBuiltinFlows(app, packageRoot());
  const { attachFlows } = await import("./loops/flows/engine.ts");
  attachFlows(app);
  // Groups watched the old way become 「关注」(channels/listen.ts).
  const moved = (await import("./loops/intake/listen.ts")).migrateWatches(app);
  if (moved) console.log(`[omem] 把 ${moved} 个盯群换成了关注`);
  // Items whose flow runs get their matter's 关注 (channels/listen-items.ts).
  const listenItems = await import("./loops/intake/listen-items.ts");
  const made = listenItems.migrateItemContexts(app);
  if (made) console.log(`[omem] 给 ${made} 件在走流程的事项建了关注`);
  // A work item's own 关注 from before it hung under a line goes into the line's (idempotent).
  const folded = listenItems.foldChildContexts(app);
  if (folded) console.log(`[omem] 把 ${folded} 个工作项的关注并进了上层`);
  // The routine switch a member kept on their account page goes into the owner's 成员的助手 for them (core/member-assist.ts).
  try {
    const routine = (await import("./kernel/identity/member-assist.ts")).moveLegacyRoutine(app);
    if (routine) console.log(`[omem] 把 ${routine} 个成员的例行整理开关并进了 设置 → 成员 → 成员的助手`);
  } catch (e) { console.warn(`[omem] 迁移成员的例行整理开关失败：${(e as Error).message}`); }
  // omem's own events (runs, reviews, questions, items, flow stages, plugin signals) as rule triggers.
  (await import("./loops/rules/omem-events.ts")).attachOmemEvents(app);
  await import("./loops/rules/channel-events.ts");
  // A rule's run that failed or was cancelled gives the messages 有人找你 left to it back (mentions/rule-return.ts).
  (await import("./loops/mentions/rule-return.ts")).attachRuleReturns(app);
  // Which built-in modules are off was settled when the data directory was opened (kernel/modules/host.ts): say so once.
  const switched = (await import("./kernel/modules/host.ts")).moduleSwitch();
  for (const id of switched.unknown) console.warn(`[omem] 设置 modules.disabled 里的 ${id} 不是内置模块，忽略`);
  for (const m of switched.off) console.log(`[omem] 模块 ${m.id} 已关闭${m.because ? `（它依赖的 ${m.because} 关着）` : ""}`);
  const { loadPlugins } = await import("./kernel/modules/plugins/registry.ts");
  await loadPlugins(app);
  (await import("./kernel/modules/plugins/services/notifier.ts")).startNotifierOutlets(app);
  const server = await startServer(app, opts);
  // Browsers others work in go through it (remote/browser-guard.ts); runs are given its address as they start.
  void import("./adapters/remote/bridge/browser-guard.ts").then((m) => m.startBrowserGuard());
  {
    const { adoptPending, compactArchiveQueue } = await import("./context/sources/intake/archive.ts");
    const n = compactArchiveQueue(app);
    if (n) console.log(`[omem] 合并了排队中的归属判断，取消 ${n} 个重复或已无事可做的任务`);
    // Waiting to be judged with no 整理 or 归属判断 run holding them (stored by a path that asked for no 整理, or before a restart).
    const adopted = adoptPending(app, 0);
    if (adopted) console.log(`[omem] ${adopted} 份待判断归属的材料没有整理会读，交给归属判断`);
  }
  {
    const { sweepRoundAsks } = await import("./loops/coding/review/review-fix.ts");
    const n = sweepRoundAsks(app);
    if (n) console.log(`[omem] ${n} 个交办或评审已经有了新的一轮（或已应用、丢弃），关掉它们旧的待处理卡片`);
  }
  {
    const { backfillAutoFollow } = await import("./loops/supervise/auto-follow.ts");
    await backfillAutoFollow(app);
    const { sweepRepeatedQuestions } = await import("./loops/supervise/supervisor-report.ts");
    const repeated = sweepRepeatedQuestions(app);
    if (repeated) console.log(`[omem] 长任务：关掉 ${repeated} 张重复提问的旧卡片，同一个问题只留最新的一张`);
    const { reconcileWaiting } = await import("./loops/coding/code-loop.ts");
    const r = reconcileWaiting(app);
    if (r.closed || r.woken || r.moved) console.log(`[omem] 修改项：关掉 ${r.closed} 张已经不等本人的卡片，为 ${r.woken} 个交办叫醒发起的助手，${r.moved} 个没有助手的交办交给本人`);
  }
  {
    // What piled up before questions lapsed by themselves (agents/ask-expiry.ts), and notifications
    // pushed before that was recorded (channels/notify-read.ts): cleared at start, not one by one later.
    const { sweepStaleAsks } = await import("./kernel/asks/ask-expiry.ts");
    const s = sweepStaleAsks(app);
    if (s.message + s.work + s.item + s.stale + s.module) console.log(`[omem] 失效的提问：本人已接着说了别的 ${s.message}，交办已结束 ${s.work}，事项已关闭 ${s.item}，太久没回答 ${s.stale}，模块已关闭 ${s.module}`);
    // The assistant's own changes to its ways stand unless taken back in a week (agents/behavior-changes.ts).
    const kept = (await import("./loops/improve/behavior-changes.ts")).settleOldChanges(app);
    if (kept) console.log(`[omem] ${kept} 条助手改动的通知过了撤回期，改动留下`);
    // Once: reviews' skill proposals still waiting take effect the way new ones do, told in one notice (agents/proposals.ts).
    try {
      const adopted = (await import("./loops/improve/proposals/learning.ts")).adoptPendingReviewSkills(app);
      if (adopted && adopted.applied + adopted.left) console.log(`[omem] 复盘提的技能改动：${adopted.applied} 条直接生效，${adopted.left} 条仍等本人定`);
    } catch (e) { console.warn(`[omem] 处理待定的复盘技能改动失败：${(e as Error).message}`); }
    // Once: the drafts agents wrote while skills still waited for a replay or `/approve` are switched on, told in one notice (agents/proposals.ts).
    try {
      const drafts = (await import("./loops/improve/proposals/learning.ts")).adoptDraftSkills(app);
      if (drafts && drafts.applied + drafts.left) console.log(`[omem] 存量的技能草稿：${drafts.applied} 个启用，${drafts.left} 个没有动`);
    } catch (e) { console.warn(`[omem] 启用存量的技能草稿失败：${(e as Error).message}`); }
    const { backfillPushed } = await import("./kernel/asks/notify-read.ts");
    const n = backfillPushed(app);
    if (n) console.log(`[omem] ${n} 条以前推到飞书的通知记为已推送，网页不再算未读`);
    // Once: cases whose “查了什么” held whole commands are worked out again, short (channels/watch-trial.ts).
    try {
      const shortened = (await import("./loops/intake/watch-trial.ts")).shortenCheckedOnce(app);
      if (shortened) console.log(`[omem] ${shortened} 个关注案例的“查了什么”改成了简短摘要`);
    } catch (e) { console.warn(`[omem] 缩短关注案例的“查了什么”失败：${(e as Error).message}`); }
  }
  for (const m of (await import("./kernel/modules/host.ts")).enabledModules()) {
    const stop = await m.start?.({ app, background: opts.background !== false });
    if (stop) server.server.once("close", stop);
  }
  startWorker(app);
  // A backup-only instance (core/node-mode.ts) keeps the API, its paired devices and the backup; the rest stays off.
  const backup = backupOnly(app);
  if (opts.background !== false && !backup) (await import("./adapters/web-search/research.ts")).startResearchPolling(app);
  startSessionCleanup(app, (runId, e) => {
    if (runId) addRunEvent(app, runId, e.type, e);
    else if (e.type === "status") console.log(`[omem] ${e.text}`);
  });
  (await import("./kernel/modules/plugins/hooks/event-delivery.ts")).startPluginDelivery(app, opts.background !== false && !backup);
  // Model IDs the backends' probes named (Doubao's numbers) show as names; old runs get the name written in a minute.
  void import("./loops/improve/probe.ts").then((m) => {
    m.loadProbedModelNames(app, false);
    if (opts.background !== false) setTimeout(() => { try { m.loadProbedModelNames(app); } catch (e) { console.warn("[omem] 补写运行的模型名失败：", (e as Error).message); } }, 60_000).unref();
  });
  if (opts.background !== false) {
    startMemoryWatch();
    // The sandbox conformance matrix (agents/sandbox-conformance.ts): once a few minutes after startup when no run is going, again when its fingerprint moves.
    void import("./kernel/agent/sandbox/sandbox-conformance.ts").then(m => m.scheduleConformance(app)).catch(e => console.warn("[omem] 沙箱兼容矩阵没有排上：" + e.message));
    // diag.heapSampling: where the V8 heap goes, while the owner has it on (core/heap-sampling.ts).
    void import("./kernel/base/diagnostics/heap-sampling.ts").then((m) => m.startHeapSampling(app));
    startLoopMonitor();
    // SQLite WAL checkpoints in a worker thread, off the main thread's commits (core/wal-checkpoint.ts); nothing on PostgreSQL.
    void import("./kernel/db/wal-checkpoint.ts").then((m) => m.startWalCheckpoints(app)).catch((e) => console.warn("[omem] 启动后台 WAL 检查点失败：", (e as Error).message));
    // The service's own health by the hour, and a word to the owner when it gets clearly worse (core/health.ts).
    void import("./kernel/base/diagnostics/health.ts").then((m) => m.startHealth(app)).catch((e) => console.warn("[omem] 启动服务状态记录失败：", (e as Error).message));
    // Temporary directories a restart interrupted (a snapshot half built, an export): nobody else removes them.
    void import("./kernel/base/diagnostics/temp-sweep.ts").then((m) => m.sweepTemp()).then((n) => { if (n) console.log(`[omem] 清掉了 ${n} 个上次没来得及删的临时目录`); });
    restartScheduler(app);
    // Plan usage limits of the logged-in accounts (agents/quota.ts), for choosing backends here and on paired devices.
    void import("./kernel/agent/accounts/quota.ts").then((m) => m.startQuotaWatch(app));
    // The cards of paired nodes (core/mesh.ts): looked at every ten minutes.
    (await import("./kernel/peers/mesh.ts")).startMesh(app);
    // Devices this one keeps a connection open to so they can call it back (core/peer-back.ts).
    (await import("./kernel/peers/peer-back.ts")).startPeerBack(app);
    if (backup) {
      console.log("[omem] 仅备份：只做备份、给配对的设备用这台的 Agent；其他定时任务、后台运行、渠道和后台循环都不开（设置 → 设备 → 这台的用途）");
      return { app, server };
    }
    // Plugins linked for development (omem plugin link): loaded again when their files or links change.
    void import("./kernel/modules/plugins/catalog/links.ts").then((m) => m.watchLinkedPlugins(app));
    // Members' logins through a plugin's method (agents/accounts.ts): refreshed before they run out, from what kv keeps.
    {
      let checking = false;
      const tick = async () => {
        if (checking) return;
        checking = true;
        try {
          const m = await import("./kernel/agent/accounts/accounts.ts");
          await m.tickAgentLogins(app);
          const credentials = await import("./kernel/agent/credentials/credentials.ts");
          await credentials.tickCredentialRefreshes(app);
          await credentials.tickCredentialChecks(app);
        } catch (e) { console.warn("[omem] 检查账号与凭据失败：", (e as Error).message); }
        finally { checking = false; }
      };
      setTimeout(tick, 20_000).unref();
      setInterval(tick, 60_000).unref();
    }
    // CI of pushed work branches (agents/code-ci.ts): watches left from before a restart carry on.
    void import("./loops/coding/checks/code-ci.ts").then((m) => m.startCiWatch(app)).catch((e) => console.warn("[omem] 启动盯 CI 失败：", (e as Error).message));
    // Wiki pages whose originals changed are checked, and loose pages sorted into folders (src/context/wiki/upkeep.ts).
    void import("./context/wiki/upkeep.ts").then((m) => m.startWikiUpkeep(app));
    // The agents' own skill folders (agents/agent-skills.ts): nothing while the takeover is off.
    {
      let last = 0;
      const tick = () => {
        // Skills that arrived or changed go to the skill organizer once they settle (agentSkills.autoOrganize).
        import("./context/skills/agent-skills.ts").then((m) => m.scheduleSkillOrganize(app)).catch((e) => console.warn("[omem] 安排整理技能分组失败：", e.message));
        const every = app.config.agentSkills.everyMinutes * 60_000;
        if (!app.config.agentSkills.takeOver || Date.now() - last < every - 5_000) return;
        last = Date.now();
        import("./context/skills/agent-skills.ts").then((m) => m.tickAgentSkills(app)).catch((e) => console.warn("[omem] 收取 Agent 自带的技能失败：", e.message));
      };
      setTimeout(tick, 15_000).unref();
      setInterval(tick, 60_000).unref();
    }
    // The owner's commands in one-to-one chats (lark.commands; nothing happens while it is off).
    setInterval(() => {
      if (app.config.lark.commands.enabled)
        import("./adapters/channels/lark/bot/lark-commands.ts").then((m) => m.pollOwnerCommands(app)).catch((e) => console.warn("[omem] 读取私聊指令失败：", e.message));
    }, 60_000).unref();
    // Rules set to check every minute (a login code someone asks for): the owner's search, not the capture.
    setInterval(() => {
      import("./loops/rules/fast.ts").then((m) => m.pollFastRules(app)).catch((e) => console.warn("[omem] 规则快速检查失败：", e.message));
    }, 60_000).unref();
    setInterval(() => {
      mark("定时：持续跟进");
      import("./loops/situations/awareness.ts").then(m => m.tickSituations(app)).catch(e => console.warn("[omem] 持续跟进的检查失败：", e.message));
    }, 15_000).unref();
    // Documents rules watch that the bot cannot subscribe to: checked on the rule's schedule instead.
    setInterval(() => {
      import("./adapters/channels/lark/docs/lark-doc-events.ts").then((m) => m.pollRuleDocs(app)).catch((e) => console.warn("[omem] 定时检查规则盯的文档失败：", e.message));
    }, 60_000).unref();
    // The owner's meetings, for meeting rules and 「关注」 (nothing runs while neither wants them).
    setInterval(() => {
      mark("定时：会议");
      import("./adapters/channels/lark/lark-meetings.ts").then((m) => m.tickMeetings(app)).catch((e) => console.warn("[omem] 跟进会议失败：", e.message));
    }, 15_000).unref();
    import("./adapters/channels/lark/messages/lark-messages.ts")
      .then((m) => m.cleanUpLarkIds(app))
      .catch((e) => console.warn("[omem] 整理飞书聊天里的 id 失败：", e.message));
    // Long jobs interrupted by a restart carry on (runs are re-queued by the worker itself).
    import("./adapters/channels/lark/docs/lark-docs.ts")
      .then((m) => m.resumeRefresh(app))
      .catch((e) => console.warn("[omem] 继续重新读取飞书文档失败：", e.message));
    // Answers given before citations were counted count too (once).
    import("./context/sources/links/cites.ts")
      .then((m) => m.backfillCites(app))
      .catch((e) => console.warn("[omem] 统计材料被引用次数失败：", e.message));
    // Citations written before anchors existed get theirs, once, in slices; one cut short by a restart
    // continues (sources/cite-backfill.ts). A minute after start, when the start's own work has settled.
    setTimeout(() => {
      import("./context/sources/links/cite-backfill.ts")
        .then((m) => { if (m.resumeCiteBackfill(app)) console.log("[omem] 开始（或继续）为已有材料补建引用锚"); })
        .catch((e) => console.warn("[omem] 补建引用锚失败：", e.message));
    }, 60_000).unref();
    // Long chats captured whole over months are put aside as history, so new messages stop rewriting
    // them (channels/lark-chat-roll.ts): a few minutes after start, a few chats at a time, once.
    import("./adapters/channels/lark/messages/lark-chat-roll.ts")
      .then((m) => m.startChatRollMigration(app))
      .catch((e) => console.warn("[omem] 安排拆分大群聊材料失败：", e.message));
    import("./adapters/channels/lark/docs/lark-wiki.ts")
      .then((m) => m.resumeCrawls(app))
      .catch((e) => console.warn("[omem] 继续爬取飞书知识库失败：", e.message));
    // Knowledge bases: pages that failed before reasons were kept get their rows (once per crawl), and
    // with `readMode: steady` a few docs are read every few minutes (nothing happens in nightly mode).
    import("./adapters/channels/lark/docs/lark-knowledge.ts")
      .then((m) => {
        const n = m.backfillFailures(app);
        if (n) console.log(`[omem] 飞书知识库：补记了 ${n} 个之前没读到的页面，可以在知识库页重试`);
      })
      .catch((e) => console.warn("[omem] 补记知识库没读到的页面失败：", e.message));
    setInterval(() => {
      if (app.config.lark.knowledge?.readMode !== "steady") return;
      import("./adapters/channels/lark/docs/lark-knowledge.ts").then((m) => m.tickKnowledgePace(app)).catch((e) => console.warn("[omem] 持续读飞书知识库失败：", e.message));
    }, 60_000).unref();
    // Compressing attachments: a job cut off by the restart carries on; media.auto picks up new files.
    void import("./kernel/base/media/media.ts").then((m) => {
      try {
        if (m.resumeMediaJob(app)) console.log("[omem] 继续上次没做完的附件压缩");
      } catch (e) {
        console.warn("[omem] 继续附件压缩失败：", (e as Error).message);
      }
      setInterval(() => {
        try { m.tickAutoCompress(app); } catch (e) { console.warn("[omem] 自动压缩附件失败：", (e as Error).message); }
      }, 60_000).unref();
    });
    // Prompt texts no turn has used for a while (agents/prompt-log.ts).
    setInterval(() => {
      void import("./kernel/agent/prompt/prompt-log.ts").then((m) => m.prunePromptLog(app)).catch((e) => console.warn("[omem] 清理提示词原文失败：", (e as Error).message));
      void import("./context/search/search-log.ts").then((m) => m.pruneSearchLog(app)).catch((e) => console.warn("[omem] 清理检索记录失败：", (e as Error).message));
      void import("./loops/chat/pair/pair-notes.ts").then(m => m.prunePairNotes(app)).catch(e => console.warn("[omem] 清理 Pair 记录失败：", (e as Error).message));
    }, 3600_000).unref();
    // The vector change log keeps its recent part (search/vectors.ts).
    setInterval(() => {
      void import("./context/search/vectors/vectors.ts").then((m) => m.pruneVectorLog(app)).catch((e) => console.warn("[omem] 清理向量变更记录失败：", (e as Error).message));
    }, 3600_000).unref();
    // Rebuild question/tag FTS rows after an upgrade, independently of the vector provider.
    void import("./context/search/asks/asks-index.ts").then((m) => {
      const step = () => {
        try {
          if (m.rebuildAsksIndexBatch(app) > 0) setTimeout(step, 1000).unref();
        } catch (e) {
          console.warn("[omem] 问法全文索引重建失败：", (e as Error).message);
          setTimeout(step, 60_000).unref();
        }
      };
      setTimeout(step, 3000).unref();
    });
    // Vectors stored as float32 values are stored packed, a small batch a second, until none are left (search/vectors.ts).
    void import("./context/search/vectors/vectors.ts").then((m) => {
      const step = () => {
        try {
          if (m.packStoredVectors(app) > 0) setTimeout(step, 1000).unref();
        } catch (e) {
          console.warn("[omem] 向量改存紧凑格式失败：", (e as Error).message);
          setTimeout(step, 60_000).unref();
        }
      };
      setTimeout(step, 20_000).unref();
    });
    {
      const loop = async () => {
        try {
          while ((await embedPending(app, 32)) > 0) await new Promise((r) => setTimeout(r, 10));
          while ((await embedPendingMemories(app, 32)) > 0) await new Promise((r) => setTimeout(r, 10));
          while ((await embedPendingAsks(app, 32)) > 0) await new Promise((r) => setTimeout(r, 10));
        } catch (e) {
          console.warn("[omem] 向量化失败：", (e as Error).message);
        }
        setTimeout(loop, 30_000).unref();
      };
      setTimeout(loop, 3000).unref();
      // Load the vector matrices before the first question needs them.
      if (app.config.embeddings.provider !== "none") setTimeout(() => {
        // A first load with no snapshot reads every vector (20+ s for a million); it is not cut short.
        readProcess(app, "vector").request({ op: "prepare" }, 10 * 60_000).catch(() => {});
      }, 1000).unref();
    }
    if (app.config.telegram.enabled) {
      const { startTelegram } = await import("./adapters/channels/telegram/telegram.ts");
      startTelegram(app).catch((e) => console.warn("[omem] Telegram 启动失败：", e.message));
    }
    if (app.config.onebot.enabled) {
      const { startOneBot } = await import("./adapters/channels/onebot/onebot.ts");
      startOneBot(app).catch((e) => console.warn("[omem] OneBot 启动失败：", e.message));
    }
    // The owner's lark-cli login gone (expired, dropped): a link to log in again, not only failures in the log.
    (await import("./adapters/channels/lark/identity/lark-auth.ts")).watchOwnerLogin(app);
    // Members read the owner by name (users.ts nameForOthers): the Feishu login's name when none was set in omem.
    if (app.config.lark.enabled) {
      const { noteOwnerLarkName } = await import("./core/users.ts");
      void (await import("./adapters/channels/lark/identity/lark-auth.ts")).cliUser().then((u) => noteOwnerLarkName(app, u?.name), () => {});
      const { startLarkBot } = await import("./adapters/channels/lark/bot/lark-bot.ts");
      startLarkBot(app)
        .catch((e) => console.warn("[omem] 飞书机器人启动失败：", e.message))
        .finally(() => retireWikiForms().catch((e) => console.warn("[omem] 关掉旧的 Wiki 问题卡片失败：", e.message)));
      if (app.config.lark.bots.some((b) => b.enabled)) {
        const { startLarkBots } = await import("./adapters/channels/lark/bot/lark-bots.ts");
        void startLarkBots(app);
      }
    }
  }
  return { app, server };
}
