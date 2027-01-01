import { dbLater, dbBegun, dbTurn, oneAtATime, startDbThreads, dbAfter, dbEvent } from "./core/db.ts";
import { seqSome } from "./core/seq.ts";
import { scheduleAsksBackfill } from "./context/search/asks/asks-backfill.ts";
import { recordIncident, installIncidentHandlers } from "./kernel/base/diagnostics/incidents.ts";
import "./kernel/agent/jobs.ts";
// Registers the run handler, so a review queued before a restart still runs.
import "./loops/improve/outcome-review.ts";
import { scheduleNoteReview, sweepItems } from "./kernel/agent/jobs.ts";
import { addRunEvent, createRun, listRuns, startWorker } from "./kernel/agent/run/runs.ts";
import { startSessionCleanup } from "./kernel/agent/session/session-cleanup.ts";
import { extensions } from "./kernel/modules/extension-points.ts";
import { App } from "./core/app.ts";
import { ensureDefaultSchedules, registerScheduleKind, restartScheduler } from "./kernel/runs/scheduler.ts";
import { hostAccount, isHostJob } from "./kernel/identity/space-jobs.ts";
import { backupOnly, relayOnly } from "./kernel/base/node-mode.ts";
import { useProcessZone } from "./core/util.ts";
import { ensurePersonalSpace, listSpaces } from "./core/spaces.ts";
import { moduleEnabled } from "./kernel/modules/switch.ts";
import { consumerActive, contextActive } from "./kernel/modules/context-state.ts";
import { embedPending, embedPendingMemories, embedPendingAsks, embedPendingFindings, embedPendingPages, embedPendingUses } from "./context/search/vectors/embeddings.ts";
import { readProcess } from "./context/search/read-process.ts";
import { fitRerankProcesses } from "./context/search/rerank.ts";
import { startMemoryWatch } from "./kernel/base/diagnostics/memory-watch.ts";
import { startDbWatch } from "./kernel/base/diagnostics/db-watch.ts";
import { mark, startLoopMonitor } from "./kernel/base/diagnostics/loop-monitor.ts";
import { startServer } from "./app/http/server.ts";
import { syncWiki } from "./context/wiki/store.ts";

registerScheduleKind("asks-backfill", async (app, s) => { await scheduleAsksBackfill(app, { spaceId: s.spaceId ?? undefined }); });
// These schedules use this installation's inbox, pages, connections and last-run cursors.
async function queuePersonalCheck(app: App, kind: "heartbeat" | "work-state", title: string) {
  const { userId, spaceId } = await hostAccount(app);
  if (await seqSome(["running", "queued"], async status => seqSome(await listRuns(app, { kind, status, spaceId }), r => isHostJob(app, r)))) return;
  await createRun(app, { kind, userId, spaceId, title });
}
registerScheduleKind("heartbeat", app => queuePersonalCheck(app, "heartbeat", "巡检"));
// Fetch, sync the repositories whose baseline moved, refresh followed branches, expire overlays (sources/code-index.ts).
registerScheduleKind("repo-sync", (app) => void import("./context/sources/code/code-index.ts").then((m) => dbAfter(() => m.repoSyncTick(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 同步代码仓库失败：${(e as Error).message}`); })));

registerScheduleKind("note-review", (app) => scheduleNoteReview(app));
registerScheduleKind("digest", (app) => import("./context/memory/digest.ts").then((m) => m.tickDigestJobs(app)));
// Stays in the core while the items module is off: its item part returns nothing then (src/context/items/module.ts),
// the coding part goes on. The item digest and the sync of external items are that module's schedules.
registerScheduleKind("item-sweep", (app) => {
  if (consumerActive("items.sweep")) void dbTurn(() => sweepItems(app)).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 事项收尾失败：", e.message); }));
  // Coding work the owner finished outside its page (pushed by hand, or carried on by a newer delegation).
  if (moduleEnabled("coding")) void import("./loops/coding/branch/code-branch.ts").then((m) => dbAfter(() => m.settleCodeWorks(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 编码收尾失败：", e.message); }));
});
registerScheduleKind("profile-review", (app) => {
  const reviews = import("./context/profiles/profile-jobs.ts").then((m) => dbAfter(() => m.nightlyProfileReviews(app)));
  // Proposals nobody answered for 14 days expire; a notice goes out two days before.
  void import("./loops/improve/proposals/expiry.ts").then((m) => dbAfter(() => m.expireProposals(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 档案建议过期处理失败：${(e as Error).message}`); }));
  // The unified proposals' own upkeep, same days: remind once, expire, fold away old drafts.
  void import("./kernel/proposals/service.ts").then((m) => dbAfter(() => m.sweepProposals(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 提议过期处理失败：${(e as Error).message}`); }));
  // People's own skills worth offering to the team (agents/skill-promote.ts): told once each.
  if (consumerActive("skills.promote")) void import("./context/skills/skill-promote.ts").then((m) => dbAfter(() => m.promoteTick(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 个人技能的晋升提示失败：${(e as Error).message}`); }));
  return reviews;
});
// The nightly second reading of reply outcomes (agents/outcome-review.ts).
registerScheduleKind("outcome-review", (app) => consumerActive("outcome-review") && void import("./loops/improve/outcome-review.ts").then((m) => dbAfter(() => m.scheduleOutcomeReview(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn(`[omem] 复查回复结果排队失败：${(e as Error).message}`); })));
registerScheduleKind("rule", (app, s) => import("./loops/rules/engine.ts").then((m) => m.fireScheduledRule(app, String((s.config as { ruleId?: string }).ruleId))));
registerScheduleKind("activity", (app) => {
  import("./context/sources/activity.ts").then((m) => dbAfter(() => m.recordCodeActivity(app))).catch((e) => dbAfter(async () => { await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) }); console.warn("[omem] 记录代码活动失败：", e.message); }));
});
// Other servers' spaces this one mirrors (core/federation.ts).
registerScheduleKind("peer-backup", (app) => {
  if (!app.config.backups.length) return;
  import("./kernel/peers/peer-backup.ts").then((m) => dbAfter(() => m.backupTick(app))).catch((e) => console.warn("[omem] 备份别的设备的数据失败：", e.message));
});

registerScheduleKind("peer-sync", (app) => {
  import("./kernel/peers/federation.ts").then((m) => dbAfter(() => m.syncAll(app))).catch((e) => console.warn("[omem] 同步其他服务的空间失败：", e.message));
});

// Material leaving the owner's personal space (sources/homing.ts): working files follow their item, new evidence is judged again.
registerScheduleKind("quality-audit", (app) => void import("./context/sources/quality/audit.ts").then((m) => dbAfter(() => m.scheduleAudit(app))).catch((e) => console.warn(`[omem] 抽检排队失败：${(e as Error).message}`)));
registerScheduleKind("archive-sweep", (app) => {
  import("./context/sources/intake/homing.ts").then((m) => dbAfter(() => m.startSweep(app))).catch((e) => console.warn("[omem] 个人空间归位巡检失败：", e.message));
  // Members' documents from before filing into team spaces was on (sources/member-homing.ts): a bounded batch a night.
  import("./context/sources/intake/member-homing.ts").then((m) => dbAfter(() => m.sweepMemberHoming(app))).catch((e) => console.warn("[omem] 成员文档归入团队空间的巡检失败：", e.message));
  // Once: what was filed before readiness was judged is looked at again, a batch a night, nothing moved (intake/member-moves.ts).
  import("./context/sources/intake/member-moves.ts").then((m) => dbAfter(() => m.reviewFiledDocs(app))).catch((e) => console.warn("[omem] 已归到团队空间的文档重看失败：", e.message));
});
// Members are told once a week which of their documents were filed into team spaces (sources/intake/member-moves.ts).
registerScheduleKind("homing-digest", (app) => void import("./context/sources/intake/member-moves.ts").then((m) => dbAfter(() => m.sendHomingDigests(app))).catch((e) => console.warn(`[omem] 归到团队空间的文档汇总没有发出：${(e as Error).message}`)));
// Group chats that kept reading empty, put to their reader as one proposal to stop reading them (sources/intake/reading-store.ts).
registerScheduleKind("erasure", (app) => void import("./context/erasure/service.ts").then((m) => dbAfter(() => m.goOn(app))).catch((e) => console.warn(`[omem] 删除的内容没有擦完：${(e as Error).message}`)));
registerScheduleKind("reading-store", (app) => void import("./context/sources/intake/reading-store.ts").then((m) => dbAfter(() => m.proposeReadingStore(app))).catch((e) => console.warn(`[omem] 只入库提议没有提成：${(e as Error).message}`)));
// What waited for a plugin to look at it, once it answers again (sources/filter/redo.ts).
registerScheduleKind("material-checks", (app) => void import("./context/sources/filter/redo.ts").then((m) => dbAfter(() => m.recover(app))).catch((e) => console.warn(`[omem] 停着的内容没有补上：${(e as Error).message}`)));
registerScheduleKind("platform-sync", (app) => void import("./kernel/modules/plugins/catalog/platforms.ts").then((m) => dbAfter(() => m.syncWatches(app))).catch((e) => console.warn(`[omem] 平台同步失败：${(e as Error).message}`)));

/** `threads`: queries run on threads of their own (core/db.ts), so none holds the service up. The service itself; a command that starts one for a moment does without. */
export type BootOptions = { port?: number; host?: string; quiet?: boolean; background?: boolean; threads?: boolean };

/** Open the library, start the API, the run worker and (optionally) background schedules. */

export async function boot(home?: string, opts: BootOptions = {}) {
  const app = await App.open(home);
  // Decide before any seeding, queue recovery, plugin loading or background checks.
  if (relayOnly(app)) return dbTurn(async () => {
    const server = await startServer(app, opts);
    if (opts.background !== false) (await import("./kernel/peers/peer-back.ts")).startPeerBack(app);
    if (!opts.quiet) console.log("[omem] 纯中继，已关闭本机任务、备份、渠道和额度检查");
    return { app, server };
  });
  if (opts.threads) startDbThreads(app.db);
  return dbTurn(() => start(app, opts));
}
async function start(app: App, opts: BootOptions) {
  // Settle the disabled interval and old drafts before any listener can process a message or release a notification.
  await (await import("./loops/mentions/state.ts")).syncMentionStartup(app);
  await (await import("./loops/situations/state.ts")).syncSituationStartup(app);
  installIncidentHandlers(app);
  useProcessZone(app.config.timezone);
  await ensurePersonalSpace(app);
  await ensureDefaultSchedules(app);
  // Built-in roles copied only to attach a skill follow the source again (builtin-roles.ts).
  const { simplifyRoleCopies, snapshotRoleFiles } = await import("./kernel/agent/prompt/builtin-roles.ts");
  snapshotRoleFiles();
  for (const n of simplifyRoleCopies(app)) console.log(`[omem] 内置角色 ${n} 只多挂了技能或工具：改成叠加设置，以后跟着源码更新`);
  // What starts here goes by the snapshot opening the data directory settled (kernel/modules/context-state.ts: the
  // modules and `context.disabled`): a closed kind's index and seeding wait for the start after it is on again.
  if (contextActive("pages")) for (const s of await listSpaces(app)) await syncWiki(app, s.id);
  if (moduleEnabled("coding")) await (await import("./loops/coding/branch/worktree-index.ts")).sweepWorktreeSpaces(app);
  {
    const ci = await import("./context/sources/code/code-index.ts");
    void dbTurn(() => ci.expireOverlays(app)).then((r) => r.dropped.length && console.log(`[omem] 清理了 ${r.dropped.length} 个过期的分支或交办索引`)).catch((e) => console.warn(`[omem] 清理分支索引失败：${(e as Error).message}`)); await dbBegun();
  }
  const { seedBuiltinSkills } = await import("./kernel/agent/prompt/specs.ts");
  const { packageRoot } = await import("./setup.ts");
  if (contextActive("skills")) {
    seedBuiltinSkills(app, packageRoot());
    await (await import("./context/skills/rule-packs.ts")).seedBundledTaskRules(app, packageRoot());
  }
  // Flows need items (src/loops/flows/context/declarations.ts): with items off they are off, and nothing listens for them.
  if (contextActive("flows")) (await import("./loops/flows/definitions.ts")).seedBuiltinFlows(app, packageRoot());
  if (consumerActive("flows.engine")) (await import("./loops/flows/engine.ts")).attachFlows(app);
  // Items whose flow runs get their matter's 关注 (channels/listen-items.ts).
  if (consumerActive("intake.items")) {
    const listenItems = await import("./loops/intake/listen-items.ts");
    const made = await listenItems.migrateItemContexts(app);
    if (made) console.log(`[omem] 给 ${made} 件在走流程的事项建了关注`);
    // A work item's own 关注 from before it hung under a line goes into the line's (idempotent).
    const folded = await listenItems.foldChildContexts(app);
    if (folded) console.log(`[omem] 把 ${folded} 个工作项的关注并进了上层`);
  }
  // omem's own events (runs, reviews, questions, items, flow stages, plugin signals) as rule triggers.
  (await import("./loops/rules/omem-events.ts")).attachOmemEvents(app);
  // A rule's run that failed or was cancelled gives the messages 有人找你 left to it back (mentions/rule-return.ts).
  (await import("./loops/mentions/rule-return.ts")).attachRuleReturns(app);
  // Which built-in modules are off was settled when the data directory was opened (kernel/modules/host.ts): say so once.
  const switched = (await import("./kernel/modules/host.ts")).moduleSwitch();
  for (const id of switched.unknown) console.warn(`[omem] 设置 modules.disabled 里的 ${id} 不是内置模块，忽略`);
  for (const m of switched.off) console.log(`[omem] 模块 ${m.id} 已关闭${m.because ? `（它依赖的 ${m.because} 关着）` : ""}`);
  // The context kinds, from the same snapshot: `context.disabled` and what the modules off took with them.
  {
    const { contextState } = await import("./kernel/modules/context-state.ts");
    const { contextOffText } = await import("./kernel/modules/context-classes.ts");
    const kinds = contextState();
    for (const id of kinds.unknown) console.warn(`[omem] 设置 context.disabled 里的 ${id} 不是已声明的种类，忽略`);
    for (const r of kinds.refused) console.warn(`[omem] 种类 ${r.id} 不能关${r.reason === "config" ? "" : `（${r.reason.replace("requires ", "它依赖的 ")} 关着）`}，照常开着`);
    for (const o of kinds.off) console.log(`[omem] ${contextOffText(o.id)}`);
  }
  const { loadPlugins } = await import("./kernel/modules/plugins/registry.ts");
  await loadPlugins(app);
  (await import("./kernel/modules/plugins/services/notifier.ts")).startNotifierOutlets(app);
  const server = await startServer(app, opts);
  // Browsers others work in go through it (remote/browser-guard.ts); runs are given its address as they start.
  void import("./adapters/remote/bridge/browser-guard.ts").then((m) => dbAfter(() => m.startBrowserGuard()));
  {
    const { adoptPending, compactArchiveQueue } = await import("./context/sources/intake/archive.ts");
    const n = await compactArchiveQueue(app);
    if (n) console.log(`[omem] 合并了排队中的归属判断，取消 ${n} 个重复或已无事可做的任务`);
    // Waiting to be judged with no 整理 or 归属判断 run holding them (stored by a path that asked for no 整理, or before a restart).
    const adopted = await adoptPending(app, 0);
    if (adopted) console.log(`[omem] ${adopted} 份待判断归属的材料没有整理会读，交给归属判断`);
  }
  if (moduleEnabled("coding")) {
    const { sweepRoundAsks } = await import("./loops/coding/review/review-fix.ts");
    const n = await sweepRoundAsks(app);
    if (n) console.log(`[omem] ${n} 个交办或评审已经有了新的一轮（或已应用、丢弃），关掉它们旧的待处理卡片`);
  }
  // 模块先认领旧工作，之后才恢复普通交办、失效提问和运行队列。
  for (const recover of extensions("beforeWorkRecovery")) await recover(app);
  if (moduleEnabled("coding")) {
    const { reconcileWaiting } = await import("./loops/coding/code-loop.ts");
    const r = await reconcileWaiting(app);
    if (r.closed || r.woken || r.moved) console.log(`[omem] 修改项：关掉 ${r.closed} 张已经不等本人的卡片，为 ${r.woken} 个交办叫醒发起的助手，${r.moved} 个没有助手的交办交给本人`);
  }
  {
    const { sweepStaleAsks } = await import("./kernel/asks/ask-expiry.ts");
    const s = await sweepStaleAsks(app);
    if (s.message + s.work + s.item + s.stale + s.module) console.log(`[omem] 失效的提问：本人已接着说了别的 ${s.message}，交办已结束 ${s.work}，事项已关闭 ${s.item}，太久没回答 ${s.stale}，模块已关闭 ${s.module}`);
    // The assistant's own changes to its ways stand unless taken back in a week (agents/behavior-changes.ts).
    const kept = await (await import("./loops/improve/behavior-changes.ts")).settleOldChanges(app);
    if (kept) console.log(`[omem] ${kept} 条助手改动的通知过了撤回期，改动留下`);
  }
  for (const m of (await import("./kernel/modules/host.ts")).enabledModules()) {
    const stop = await m.start?.({ app, background: opts.background !== false });
    if (stop) server.server.once("close", stop);
  }
  await startWorker(app);
  // A backup-only instance (core/node-mode.ts) keeps the API, its paired devices and the backup; the rest stays off.
  const backup = backupOnly(app);
  if (opts.background !== false && !backup) (await import("./adapters/web-search/research.ts")).startResearchPolling(app);
  startSessionCleanup(app, (runId, e) => dbLater(async () => {
    if (runId) await addRunEvent(app, runId, e.type, e);
    else if (e.type === "status") console.log(`[omem] ${e.text}`);
  }));
  (await import("./kernel/modules/plugins/hooks/event-delivery.ts")).startPluginDelivery(app, opts.background !== false && !backup);
  // Model IDs the backends' probes named (Doubao's numbers) show as names; old runs get the name written in a minute.
  void import("./loops/improve/probe.ts").then((m) => dbAfter(async () => {
    await m.loadProbedModelNames(app, false);
    if (opts.background !== false) setTimeout(() => dbEvent(async () => { try { await m.loadProbedModelNames(app); } catch (e) { console.warn("[omem] 补写运行的模型名失败：", (e as Error).message); } }), 60_000).unref();
  })).catch((e) => console.warn("[omem] 读取模型的显示名失败：", (e as Error).message));
  if (opts.background !== false) {
    startMemoryWatch();
    // The sandbox conformance matrix (agents/sandbox-conformance.ts): once a few minutes after startup when no run is going, again when its fingerprint moves.
    void import("./kernel/agent/sandbox/sandbox-conformance.ts").then(m => dbAfter(() => m.scheduleConformance(app))).catch(e => console.warn("[omem] 沙箱兼容矩阵没有排上：" + e.message));
    // diag.heapSampling: where the V8 heap goes, while the owner has it on (core/heap-sampling.ts).
    void import("./kernel/base/diagnostics/heap-sampling.ts").then((m) => m.startHeapSampling(app));
    startLoopMonitor();
    startDbWatch();
    // SQLite WAL checkpoints in a worker thread, off the main thread's commits (core/wal-checkpoint.ts); nothing on PostgreSQL.
    void import("./kernel/db/wal-checkpoint.ts").then((m) => m.startWalCheckpoints(app)).catch((e) => console.warn("[omem] 启动后台 WAL 检查点失败：", (e as Error).message));
    // The service's own health by the hour, and a word to the owner when it gets clearly worse (core/health.ts).
    void import("./kernel/base/diagnostics/health.ts").then((m) => dbAfter(() => m.startHealth(app))).catch((e) => console.warn("[omem] 启动服务状态记录失败：", (e as Error).message));
    // Temporary directories a restart interrupted (a snapshot half built, an export): nobody else removes them.
    void import("./kernel/base/diagnostics/temp-sweep.ts").then((m) => m.sweepTemp()).then((n) => { if (n) console.log(`[omem] 清掉了 ${n} 个上次没来得及删的临时目录`); });
    await restartScheduler(app);
    // Processed copies in team spaces follow their originals (sources/filter/share.ts).
    void import("./context/sources/filter/share.ts").then((m) => dbAfter(() => m.followOriginals(app))).catch((e) => console.warn("[omem] 团队空间里的加工稿没有跟上原文：", (e as Error).message));
    // Plan usage limits of the logged-in accounts (agents/quota.ts), for choosing backends here and on paired devices.
    void import("./kernel/agent/accounts/quota.ts").then((m) => dbAfter(() => m.startQuotaWatch(app))).catch((e) => console.warn("[omem] 启动账号额度检查失败：", (e as Error).message));
    // The cards of paired nodes (core/mesh.ts): looked at every ten minutes.
    (await import("./kernel/peers/mesh.ts")).startMesh(app);
    // Devices this one keeps a connection open to so they can call it back (core/peer-back.ts).
    (await import("./kernel/peers/peer-back.ts")).startPeerBack(app);
    if (backup) {
      console.log("[omem] 仅备份：只做备份、给配对的设备用这台的 Agent；其他定时任务、后台运行、渠道和后台循环都不开（设置 → 设备 → 这台的用途）");
      return { app, server };
    }
    // Runs that gave up waiting for an AI: one card per AI, counted up and closed when it is over.
    void import("./kernel/agent/prompt/ai-wait-notice.ts").then((m) => dbAfter(() => m.startAiWaitNotices(app))).catch((e) => console.warn("[omem] 启动等 AI 的通知失败：", (e as Error).message));
    // Plugins linked for development (omem plugin link): loaded again when their files or links change.
    void import("./kernel/modules/plugins/catalog/links.ts").then((m) => dbAfter(() => m.watchLinkedPlugins(app))).catch((e) => console.warn("[omem] 盯开发中的插件失败：", (e as Error).message));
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
      setTimeout(() => dbEvent(() => tick()), 20_000).unref();
      setInterval(() => dbEvent(() => tick()), 60_000).unref();
    }
    // CI of pushed work branches (agents/code-ci.ts): watches left from before a restart carry on.
    void import("./loops/coding/checks/code-ci.ts").then((m) => m.startCiWatch(app)).catch((e) => console.warn("[omem] 启动盯 CI 失败：", (e as Error).message));
    // Rules set to check every minute (a login code someone asks for): the owner's search, not the capture.
    setInterval(() => {
      import("./loops/rules/fast.ts").then((m) => dbAfter(() => m.pollFastRules(app))).catch((e) => console.warn("[omem] 规则快速检查失败：", e.message));
    }, 60_000).unref();
    setInterval(() => {
      if (!consumerActive("situations.follow")) return;
      mark("定时：持续跟进");
      import("./loops/situations/awareness.ts").then(m => dbAfter(() => m.tickSituations(app))).catch(e => console.warn("[omem] 持续跟进的检查失败：", e.message));
    }, 15_000).unref();
    // Citations written before anchors existed get theirs, once, in slices; one cut short by a restart
    // continues (sources/cite-backfill.ts). A minute after start, when the start's own work has settled.
    setTimeout(() => {
      import("./context/sources/links/cite-backfill.ts")
        .then((m) => dbAfter(async () => { if (await m.resumeCiteBackfill(app)) console.log("[omem] 开始（或继续）为已有材料补建引用锚"); }))
        .catch((e) => console.warn("[omem] 补建引用锚失败：", e.message));
    }, 60_000).unref();
    // Chats cut an earlier way are cut again, a stretch at a time.
    void import("./context/sources/jobs/recut.ts").then((m) => m.startRecut(app)).catch((e) => console.warn("[omem] 启动重切群聊失败：", (e as Error).message));
    // Compressing attachments: a job cut off by the restart carries on; media.auto picks up new files.
    void import("./kernel/base/media/media.ts").then((m) => dbAfter(async () => {
      try {
        if (await m.resumeMediaJob(app)) console.log("[omem] 继续上次没做完的附件压缩");
      } catch (e) {
        console.warn("[omem] 继续附件压缩失败：", (e as Error).message);
      }
      setInterval(oneAtATime(async () => {
        try { await m.tickAutoCompress(app); } catch (e) { console.warn("[omem] 自动压缩附件失败：", (e as Error).message); }
      }), 60_000).unref();
    }));
    // Prompt texts no turn has used for a while (agents/prompt-log.ts).
    setInterval(() => {
      void import("./kernel/agent/prompt/prompt-log.ts").then((m) => m.prunePromptLog(app)).catch((e) => console.warn("[omem] 清理提示词原文失败：", (e as Error).message));
      void import("./context/search/search-log.ts").then((m) => dbAfter(() => m.pruneSearchLog(app))).catch((e) => console.warn("[omem] 清理检索记录失败：", (e as Error).message));
      void import("./context/search/uses/uses.ts").then((m) => dbAfter(() => m.pruneUses(app))).catch((e) => console.warn("[omem] 清理以往用过的记录失败：", (e as Error).message));
      void import("./context/search/candidates.ts").then((m) => dbAfter(() => m.pruneCandidates(app))).catch((e) => console.warn("[omem] 清理检索候选失败：", (e as Error).message));
      void import("./kernel/base/diagnostics/injection-uses.ts").then((m) => dbAfter(() => m.pruneInjectionUses(app))).catch((e) => console.warn("[omem] 合并自动带上的内容的使用记录失败：", (e as Error).message));
      void import("./loops/supervise/script-checks.ts").then((m) => dbAfter(() => m.pruneScriptChecks(app))).catch((e) => console.warn("[omem] 清理脚本检查记录失败：", (e as Error).message));
      void import("./context/search/search-archive.ts").then((m) => m.pruneSearchArchive(app)).catch((e) => console.warn("[omem] 清理归档的检索记录失败：", (e as Error).message));
      void import("./context/sources/versions.ts").then((m) => dbAfter(() => m.pruneVersions(app))).catch((e) => console.warn("[omem] 清理材料旧版失败：", (e as Error).message));
      void import("./loops/chat/pair/pair-notes.ts").then(m => dbAfter(() => m.prunePairNotes(app))).catch(e => console.warn("[omem] 清理 Pair 记录失败：", (e as Error).message));
      void import("./kernel/identity/capture/rules.ts").then(m => dbAfter(() => m.pruneNotKept(app))).catch(e => console.warn("[omem] 清理没收下的记录失败：", (e as Error).message));
      void import("./kernel/agent/answer/check/store.ts").then(m => dbAfter(() => m.pruneOutputChecks(app))).catch(e => console.warn("[omem] 清理输出检查记录失败：", (e as Error).message));
    }, 3600_000).unref();
    // The vector change log keeps its recent part (search/vectors.ts).
    setInterval(() => {
      void import("./context/search/vectors/vectors.ts").then((m) => dbAfter(() => m.pruneVectorLog(app))).catch((e) => console.warn("[omem] 清理向量变更记录失败：", (e as Error).message));
    }, 3600_000).unref();
    {
      const loop = async () => {
        try {
          while ((await embedPending(app, 32)) > 0) await new Promise((r) => setTimeout(r, 10));
          // Memories, and the questions written for pages and memories, are embedded only while their kind is on.
          while (contextActive("memory") && (await embedPendingMemories(app, 32)) > 0) await new Promise((r) => setTimeout(r, 10));
          while ((contextActive("pages") || contextActive("memory")) && (await embedPendingAsks(app, 32)) > 0) await new Promise((r) => setTimeout(r, 10));
          // A first pass over reading results, past questions and every page takes hours: a minute of it at a time, so that new materials come first.
          const until = Date.now() + 60_000;
          while (Date.now() < until && (await embedPendingFindings(app)) > 0) await new Promise((r) => setTimeout(r, 10));
          while (Date.now() < until && (await embedPendingUses(app)) > 0) await new Promise((r) => setTimeout(r, 10));
          while (contextActive("pages") && Date.now() < until && (await embedPendingPages(app)) > 0) await new Promise((r) => setTimeout(r, 10));
        } catch (e) {
          console.warn("[omem] 向量化失败：", (e as Error).message);
        }
        setTimeout(() => dbEvent(() => loop()), 30_000).unref();
      };
      setTimeout(() => dbEvent(() => loop()), 3000).unref();
      // The processes that answer full-text queries: started now, the first search does not wait for them.
      const warming = setTimeout(() => readProcess(app).warm(), 500).unref();
      app.events.once("close", () => clearTimeout(warming));
      // Load the vector matrices before the first question needs them.
      if (app.config.embeddings.provider !== "none") setTimeout(() => {
        // A first load with no snapshot reads every vector (20+ s for a million); it is not cut short.
        readProcess(app, "vector").request({ op: "prepare" }, 10 * 60_000).catch(() => {});
      }, 1000).unref();
      // The reranking model too, and again whenever a process is gone or the settings changed (search/rerank.ts).
      const fitRerank = () => void fitRerankProcesses(app).catch((e) => console.warn("[omem] 重排进程没有就位：", (e as Error).message));
      setTimeout(fitRerank, 1500).unref();
      const every = setInterval(fitRerank, 60_000).unref();
      app.events.on("settings.saved", fitRerank);
      app.events.once("close", () => clearInterval(every));
    }
  }
  return { app, server };
}
