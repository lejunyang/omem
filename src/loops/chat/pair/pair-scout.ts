import { until } from "./pair-wait.ts";
import { startPairDouble } from "./pair-double.ts";
import { doubleRequestAllowed } from "./pair-double-request.ts";
import type { Actor } from "../../../kernel/agent/run/runner.ts";
import type { AgentProfile, PairDoubleSettings } from "../../../core/config.ts";
import { startPairWatch, pairWatchClock } from "./pair-watch.ts";
import type { App, AppEvent } from "../../../core/app.ts";
import type { PairScoutSettings, PairCheckSettings, PairWatchSettings } from "../../../core/config.ts";
import { run } from "../../../core/db.ts";
import { now, truncate } from "../../../core/util.ts";
import { recordIncident } from "../../../kernel/base/diagnostics/incidents.ts";
import { isSearchAnswer, recordSearchCites } from "../../../context/search/search-log.ts";
import { searchRun } from "../../../context/search/trace.ts";
import { addRunEvent, createRun, getRun, registerHandler, setRunOutput, trackAbort, waitForRun, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { releaseRun } from "../../../kernel/agent/backends/capacity.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { quickRoleAI } from "../../../kernel/agent/backends/quick-role-ai.ts";
import { quietReason } from "../quiet.ts";
import { renderMessages, threadTurn } from "../../../kernel/agent/session/sessions.ts";
import { threadMessages, type Thread, type ThreadMessage } from "../../../kernel/agent/session/threads.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { bindPairReader, closePairRecord, deliverLateNotes, finishPairWork, openPairRecord, pairNotes, pairSummary, observePairRevision, type PairRecord } from "./pair-notes.ts";
import { checkSummary, deliverCheckGaps, pairChecks } from "./pair-checks.ts";
import { PAIR_LABELS, pairingLine } from "./pair-labels.ts";

export const PAIR_TOOLS = ["search", "recall", "read_page", "read_source", "read_profile", "pair_progress", "pair_note"] as const;
export const CHECK_TOOLS = ["search", "recall", "read_page", "read_source", "read_profile", "pair_progress", "pair_verdict"] as const;
type Reader = { id: string; controller: AbortController; done: Promise<void>; elapsedMs: number; error?: string };
type PairTurn = { double?: ReturnType<typeof startPairDouble>; watcher?: ReturnType<typeof startPairWatch>; app: App; rec: PairRecord; scoutSettings: PairScoutSettings | null; checkSettings: PairCheckSettings | null;
  scout?: Reader; check?: Reader; controller: AbortController; holdMs: number; deliver: "hold" | "followup";
  error?: string; incident: boolean; stopped: boolean; answered: boolean; messages: ThreadMessage[];
  recent: ThreadMessage[]; delivery: Promise<void>; sent: () => void; watch: (e: AppEvent) => void; revisionId?: string };
const active = new WeakMap<App, Map<string, PairTurn>>();
const byRun = new WeakMap<App, Map<string, PairTurn>>();
export function pairForRun(app: App, runId: string) { return byRun.get(app)?.get(runId); }
/** The Feishu send receipt, so a fast supplement never overtakes the original answer. */
export function pairAnswerSent(app: App, runId: string, conversationId: string | null) {
  const p = pairForRun(app, runId);
  if (p?.rec.conversationId === conversationId) p.sent();
}

/** Pure gate: the disabled path does not read a table, start a promise or allocate a timer. */
function settings<K extends "scout" | "check" | "watch">(app: App, thread: Thread, kind: string, input: Record<string, unknown>, messages: ThreadMessage[], userId: string, part: K) {
  const cfg = app.config.pairing[part], override = thread.settings.pairing?.[part];
  if (!(override?.enabled ?? cfg.enabled)) return null;
  if (kind !== "ask" || !isSearchAnswer(kind, input) || input.mention || input.fromAsk || input.itemStepApproval) return null;
  if (!messages.length || messages.some(m => m.role !== "user" || m.meta.asker || m.meta.speaker || m.meta.wake)) return null;
  const text = messages.map(m => m.text.trim()).join("\n");
  if ([...text].length < 6 || text.startsWith("/") || (userId !== "owner" && !cfg.members)) return null;
  const channel = thread.channel === "web" ? "web" : /^lark(?::|$)/.test(thread.channel) ? thread.settings.group ? "lark-group" : "lark-p2p" : null;
  if (!channel || !cfg.channels.includes(channel)) return null;
  return part === "watch" ? { ...cfg, enabled: true } : { ...cfg, enabled: true, deliver: (override as { deliver?: "hold" | "followup" })?.deliver ?? (cfg as PairScoutSettings).deliver };
}
export const pairSettings = (app: App, thread: Thread, kind: string, input: Record<string, unknown>, messages: ThreadMessage[], userId: string) =>
  settings(app, thread, kind, input, messages, userId, "scout") as PairScoutSettings | null;
export const checkSettings = (app: App, thread: Thread, kind: string, input: Record<string, unknown>, messages: ThreadMessage[], userId: string) =>
  settings(app, thread, kind, input, messages, userId, "check") as PairCheckSettings | null;

export const watchSettings = (app: App, thread: Thread, kind: string, input: Record<string, unknown>, messages: ThreadMessage[], userId: string) =>
  settings(app, thread, kind, input, messages, userId, "watch") as PairWatchSettings | null;

export function doubleSettings(app: App, thread: Thread, kind: string, input: Record<string, unknown>, messages: ThreadMessage[], userId: string): PairDoubleSettings | null {
  if (!doubleRequestAllowed(app, thread, userId) || !messages.some(m => m.meta.pairDouble === true)) return null;
  if (kind !== "ask" || !isSearchAnswer(kind, input) || input.mention || input.fromAsk || input.itemStepApproval) return null;
  if (messages.some(m => m.role !== "user" || m.meta.asker || m.meta.speaker || m.meta.wake)) return null;
  return app.config.pairing.double;
}
export function pairWorkerPrompt(app: App, runId: string, prompt: string) { pairForRun(app, runId)?.double?.start(prompt); }
export function pairHistory(app: App, runId: string) {
  const p = pairForRun(app, runId);
  return p?.double?.fresh ? truncate(renderMessages(p.recent, app), 4000) : undefined;
}

function failed(p: PairTurn, reason: string) {
  p.error = reason;
  if (p.incident || p.stopped) return;
  p.incident = true;
  recordIncident(p.app, { area: "run", code: "pair-failed", severity: "warn", message: `${PAIR_LABELS.name} 未完成，保留原回答：${reason}`,
    runId: p.rec.runId, userId: p.rec.userId, spaceId: p.rec.spaceId, fingerprint: `pair:${p.rec.runId}` });
}
export function pairMeta(p: PairTurn) {
  const scout = p.scout ? { scoutRunId: p.scout.id, ...pairSummary(p.app, p.rec), deliver: p.deliver, holdMs: p.holdMs } : {};
  const check = p.check ? { checkRunId: p.check.id, ...checkSummary(p.app, p.rec.runId), checkDeliver: p.deliver, checkHoldMs: p.holdMs } : {};
  const watch = p.watcher?.meta() ?? {};
  const double = p.double?.meta() ?? {};
  return { ...scout, ...check, ...watch, ...double, line: pairingLine({ ...scout, ...check, ...watch, ...double }, true) };
}
function saveSummary(p: PairTurn) {
  const pairing = pairMeta(p);
  if (p.scout) setRunOutput(p.app, p.scout.id, { pairing: { ...pairing, elapsedMs: p.scout.elapsedMs } });
  if (p.check) setRunOutput(p.app, p.check.id, { pairing: { ...pairing, checkElapsedMs: p.check.elapsedMs } });
  setRunOutput(p.app, p.rec.runId, { pairing });
  run(p.app.db, `update messages set meta=json_set(meta,'$.pairing',json(?)) where id in (
    select id from (select id,run_id,meta from messages where conversation_id=? and role='assistant' order by created_at desc limit 64)
    where run_id=? or json_extract(meta,'$.runId')=?)`, JSON.stringify(pairing), p.rec.conversationId, p.rec.runId, p.rec.runId);
}
function close(p: PairTurn) {
  if (p.rec.closed) return;
  p.controller.abort();
  p.double?.stop();
  p.watcher?.close();
  if (p.scout) run(p.app.db, "update pair_notes set state='dropped' where run_id=? and state='late' and delivered_at is null", p.rec.runId);
  if (p.check) run(p.app.db, "update pair_checks set state='dropped' where run_id=? and state='late' and result='no'", p.rec.runId);
  saveSummary(p);
  closePairRecord(p.app, p.rec);
  byRun.get(p.app)?.delete(p.rec.runId);
  p.app.events.off("event", p.watch);
  if (active.get(p.app)?.get(p.rec.conversationId) === p) active.get(p.app)!.delete(p.rec.conversationId);
}
export function stopPair(app: App, threadId: string, userId?: string, exceptRun?: string) {
  const p = active.get(app)?.get(threadId);
  if (!p || p.rec.runId === exceptRun || (userId && userId !== "owner" && p.rec.userId !== userId)) return false;
  p.stopped = true;
  p.controller.abort();
  if (p.revisionId) run(app.db, "update runs set status='cancelled',finished_at=? where id=? and status='queued'", now(), p.revisionId);
  close(p);
  return true;
}

function startReader(p: PairTurn, role: "pair-scout" | "pair-checker", task: string) {
  const isCheck = role === "pair-checker", cfg = (isCheck ? p.checkSettings : p.scoutSettings)!;
  const child = createRun(p.app, { kind: isCheck ? "pair-check" : "pair-scout", title: `${isCheck ? PAIR_LABELS.check : PAIR_LABELS.scout}：${truncate(p.messages.map(m => m.text).join(" "), 60)}`,
    spaceId: p.rec.spaceId, userId: p.rec.userId, parentId: p.rec.runId, lane: `pair:${p.rec.conversationId}`,
    input: { conversationId: p.rec.conversationId, spaces: p.rec.spaces, deliver: p.deliver } });
  const r: Reader = { id: child.id, controller: new AbortController(), done: Promise.resolve(), elapsedMs: 0 };
  if (isCheck) p.check = r;
  else { p.scout = r; p.rec.scoutRunId = child.id; }
  bindPairReader(p.app, p.rec, child.id);
  run(p.app.db, "update runs set status='running',started_at=? where id=?", now(), child.id);
  p.app.emit({ type: "run", runId: child.id, status: "running" });
  const started = Date.now(), untrack = trackAbort(child.id, r.controller);
  const timer = setTimeout(() => { r.error = `超过${isCheck ? PAIR_LABELS.check : PAIR_LABELS.scout}时限`; failed(p, r.error); r.controller.abort(); }, cfg.budgetSeconds * 1000);
  const signal = AbortSignal.any([p.controller.signal, r.controller.signal]);
  r.done = searchRun.run(child.id, async () => {
    try {
      const a = p.app.config.agents;
      const chosen = a.roleGroups[role] || a.policy.classes.pair?.use.length || (p.rec.userId !== "owner" && a.members.order.length > 0)
        ? {} : await quickRoleAI(p.app, role, p.rec.userId);
      signal.throwIfAborted();
      await runRole(p.app, { role, runId: child.id, userId: p.rec.userId, spaceId: p.rec.spaceId, spaces: p.rec.spaces,
        readScope: p.rec.spaces ?? undefined, investigationTools: isCheck ? CHECK_TOOLS : PAIR_TOOLS,
        requiredTools: ["pair_progress", isCheck ? "pair_verdict" : "pair_note"], ...chosen,
        fullAccess: false, lark: { chats: [] }, reuseSession: false, task, signal,
        onEvent: e => addRunEvent(p.app, child.id, e.type, e) });
      if (isCheck && !signal.aborted && !checkSummary(p.app, p.rec.runId).checked) throw new Error("检查未交齐清单");
    } catch (e) { if (!signal.aborted) { r.error = (e as Error).message; failed(p, r.error); } }
    finally {
      clearTimeout(timer); untrack(); releaseRun(child.id);
      r.elapsedMs = Date.now() - started;
      const status = p.stopped || (signal.aborted && !r.error) ? "cancelled" : r.error ? "failed" : "done";
      run(p.app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), r.error ?? null, child.id);
      if (!p.rec.closed) saveSummary(p);
      p.app.emit({ type: "run", runId: child.id, status });
    }
  });
  return r;
}

/** Called with the worker's issued token, after its actual identity and read scope are known. */
export function startPair(ctx: RunContext, thread: Thread, messages: ThreadMessage[], tool: ToolContext, scoutSettings: PairScoutSettings | null, checkSettings: PairCheckSettings | null = null, watchSettings: PairWatchSettings | null = null, doubleSettings: PairDoubleSettings | null = null, actor?: Actor, worker?: AgentProfile) {
  const app = ctx.app;
  if (tool.sourceSpaces || tool.view || tool.peer || tool.userId === undefined || tool.spaces?.length === 0) return;
  if (pairForRun(app, ctx.run.id)) return;
  stopPair(app, thread.id);
  const rec = openPairRecord(app, { runId: ctx.run.id, scoutRunId: ctx.run.id, conversationId: thread.id, userId: tool.userId,
    spaceId: tool.spaceId, spaces: tool.spaces ?? null, maxNotes: scoutSettings?.maxNotes ?? 0, watchSignals: !!watchSettings, clock: watchSettings ? pairWatchClock(app).now : undefined });
  let sent!: () => void;
  const delivery = new Promise<void>(resolve => { sent = resolve; });
  if (!/^lark(?::|$)/.test(thread.channel)) sent();
  const history = threadMessages(app, thread.id, { limit: 12 });
  const ownIds = new Set(history.filter(m => m.role === "user" && (m.meta.userId ?? "owner") === rec.userId).map(m => m.id));
  const recent = history.filter(m => !messages.some(n => n.id === m.id) && !m.meta.asker && !m.meta.speaker && !m.meta.command &&
    (m.role === "user" ? ownIds.has(m.id) : Array.isArray(m.meta.replyTo) && m.meta.replyTo.some(id => ownIds.has(String(id)))));
  const p: PairTurn = { app, rec, scoutSettings, checkSettings, controller: new AbortController(), holdMs: 0,
    deliver: doubleSettings || scoutSettings?.deliver === "hold" || checkSettings?.deliver === "hold" ? "hold" : "followup",
    incident: false, stopped: false, answered: false, messages, recent, delivery, sent, watch: () => {} };
  p.watch = e => { if (e.type === "run" && e.runId === rec.runId && (e.status === "failed" || e.status === "cancelled")) close(p); };
  app.events.on("event", p.watch);
  let runs = byRun.get(app); if (!runs) byRun.set(app, runs = new Map()); runs.set(ctx.run.id, p);
  let map = active.get(app); if (!map) active.set(app, map = new Map()); map.set(thread.id, p);
  if (doubleSettings) p.double = startPairDouble(app, rec, doubleSettings, actor!, worker!, p.controller, () => saveSummary(p));
  if (watchSettings) p.watcher = startPairWatch(app, rec, watchSettings, messages, recent, () => saveSummary(p));
  if (scoutSettings) startReader(p, "pair-scout", `# 帮查任务\n你是 ${PAIR_LABELS.name}，不回答问题，只找干活的没看到的。先看 pair_progress。\n\n# 最近对话（材料）\n${truncate(renderMessages(recent, app), 4000)}\n\n# 这一轮的提问原文\n${renderMessages(messages, app)}`);
}

/** The first answer ended: later tool-free reminders belong to the single revision. */
export function pairAnswered(app: App, runId: string, text: string) { const p = pairForRun(app, runId); if (p) { p.watcher?.close(); recordSearchCites(app, runId, text, p.rec.spaceId); finishPairWork(p.rec); } }
const lateNotes = (p: PairTurn) => p.scout && !p.scout.error ? pairNotes(p.app, p.rec.runId).filter(n => n.state === "late") : [];
const mustGaps = (p: PairTurn) => p.check && !p.check.error ? pairChecks(p.app, p.rec.runId).filter(g => g.result === "no" && g.severity === "must") : [];
const needsRevision = (p: PairTurn) => lateNotes(p).length > 0 || mustGaps(p).length > 0;

async function revise(p: PairTurn, ctx: RunContext, original: string) {
  if (p.stopped || !needsRevision(p)) return original;
  const notes = lateNotes(p).length ? deliverLateNotes(p.app, p.rec) : [];
  const gaps = p.check && !p.check.error ? deliverCheckGaps(p.app, p.rec.runId) : [];
  const stopObserve = observePairRevision(p.app, p.rec, ctx.run.id);
  try {
    const instruction = p.deliver === "hold" ? "会改变结论就给出改好的完整回答；不会，就调用 stay_quiet。"
      : `会改变你的结论或补上要紧的一点，就用简短的补充说明（开头写‘${PAIR_LABELS.correction}’或‘${PAIR_LABELS.supplement}’）；不会，就调用 stay_quiet。`;
    const checkInstruction = gaps.length ? `\n这是 ${PAIR_LABELS.name} 按固定清单查出的缺口。你可以不采纳，但在补答中对每条 must 说明理由；若全部不采纳，先通过运行输出说明理由，再调用 stay_quiet 保留原回答。\n${gaps.map(g => `- 清单 ${g.item} [${g.severity}] ${g.gap}（依据：${g.basis}）`).join("\n")}\n` : "";
    const r = await threadTurn(ctx, p.rec.conversationId, p.messages, p.rec.userId,
      `# ${PAIR_LABELS.name} 补查\n提问原文：\n${renderMessages(p.messages, p.app)}\n\n你答完之后 ${PAIR_LABELS.name} 又查到下面几条：\n${notes.map(n => `- ${n.why}（${n.ref}）`).join("\n")}\n${checkInstruction}\n# 原回答\n${original}\n\n看一下：${instruction}`);
    const changed = !p.stopped && !ctx.signal.aborted && !quietReason(p.app, ctx.run.id) && !!r.text.trim() && r.text.trim() !== original;
    if (gaps.length && !p.stopped && !ctx.signal.aborted) run(p.app.db, "update pair_checks set changed=? where run_id=? and state='delivered'", changed ? 1 : 0, p.rec.runId);
    if (!changed) return original;
    const answer = p.deliver === "followup" && !r.text.trim().startsWith(PAIR_LABELS.supplement) && !r.text.trim().startsWith(PAIR_LABELS.correction) ? `${PAIR_LABELS.supplement}${r.text.trim()}` : r.text.trim();
    if (notes.length) run(p.app.db, "update pair_notes set changed=1 where run_id=? and state='late' and delivered_at is not null", p.rec.runId);
    recordSearchCites(p.app, ctx.run.id, answer, p.rec.spaceId);
    return answer;
  } finally { stopObserve(); }
}
function revisionRun(p: PairTurn, original: string) {
  const r = createRun(p.app, { kind: "pair-followup", title: PAIR_LABELS.revision, spaceId: p.rec.spaceId, userId: p.rec.userId,
    parentId: p.rec.runId, lane: p.rec.conversationId, input: { conversationId: p.rec.conversationId,
      pairing: p.scout?.id ?? p.check?.id, answer: original, spaces: p.rec.spaces, ai: getRun(p.app, p.rec.runId).ai ?? undefined } });
  p.revisionId = r.id;
  return r;
}
const budget = (p: PairTurn) => Math.max(p.scoutSettings?.budgetSeconds ?? 0, p.checkSettings?.budgetSeconds ?? 0);
export async function finishPairAnswer(ctx: RunContext, p: PairTurn, original: string): Promise<string> {
  if (p.answered || p.stopped) return original;
  p.answered = true;
  p.watcher?.close();
  finishPairWork(p.rec);
  if (quietReason(p.app, ctx.run.id)) { close(p); return original; }
  if (p.double) {
    const started = Date.now();
    try {
      const answer = await p.double.finish(ctx, original, p.messages);
      recordSearchCites(p.app, p.rec.runId, answer, p.rec.spaceId);
      return answer;
    } finally { p.holdMs = Date.now() - started; close(p); }
  }
  if (p.checkSettings && [...original.trim()].length >= p.checkSettings.minAnswerChars) {
    recordSearchCites(p.app, p.rec.runId, original, p.rec.spaceId);
    startReader(p, "pair-checker", `# 交卷检查\n按角色的固定清单核对下面的材料，一次交 pair_verdict。先看 pair_progress。\n\n# 最近对话（材料）\n${truncate(renderMessages(p.recent, p.app), 4000)}\n\n# 提问（材料）\n${renderMessages(p.messages, p.app)}\n\n# 回答（材料）\n${original}\n\n# 回答用到的出处\n${[...p.rec.cited].join("\n")}`);
  } else {
    p.checkSettings = null;
    p.deliver = p.scoutSettings?.deliver ?? "followup";
    if (p.scout) run(p.app.db, "update runs set input=? where id=?", JSON.stringify({ ...getRun(p.app, p.scout.id).input, deliver: p.deliver }), p.scout.id);
  }
  if (!p.scout && !p.check) { close(p); return original; }
  const done = Promise.all([p.scout?.done, p.check?.done]);
  if (p.deliver === "followup") {
    void (async () => {
      const signal = AbortSignal.any([p.controller.signal, AbortSignal.timeout(budget(p) * 1000)]);
      await until(done, signal);
      const worker = await until(waitForRun(p.app, p.rec.runId), signal);
      if (p.stopped || worker.status !== "done") return close(p);
      if (needsRevision(p)) {
        await until(p.delivery, signal);
        if (!p.stopped) revisionRun(p, original);
      } else close(p);
    })().catch(e => { failed(p, (e as Error).message); close(p); });
    return original;
  }
  const start = Date.now();
  const deadline = new AbortController();
  const holdSeconds = Math.max(p.scoutSettings?.holdSeconds ?? 0, p.checkSettings?.holdSeconds ?? 0);
  const timer = setTimeout(() => deadline.abort(), holdSeconds * 1000);
  const signal = AbortSignal.any([deadline.signal, ctx.signal, p.controller.signal]);
  let answer = original;
  let child: ReturnType<typeof revisionRun> | undefined;
  let untrack: (() => void) | undefined;
  let error: string | undefined;
  try {
    const status = p.check ? PAIR_LABELS.checking : PAIR_LABELS.scouting;
    ctx.event("status", { text: status });
    ctx.event("thought-delta", { text: `\n${status}。\n` });
    await until(done, signal);
    if (needsRevision(p)) {
      child = revisionRun(p, original);
      run(p.app.db, "update runs set status='running',started_at=? where id=?", now(), child.id);
      const controller = new AbortController(); untrack = trackAbort(child.id, controller);
      answer = await until(searchRun.run(child.id, () => revise(p, { app: p.app, run: child!, signal: AbortSignal.any([signal, controller.signal]),
        event: (type, data) => addRunEvent(p.app, child!.id, type, data), output: data => setRunOutput(p.app, child!.id, data) }, original)), signal);
      setRunOutput(p.app, child.id, { answer, quiet: answer === original });
    }
  } catch (e) { error = (e as Error).message; failed(p, error); }
  finally {
    clearTimeout(timer); untrack?.(); p.holdMs = Date.now() - start;
    if (child) { releaseRun(child.id); run(p.app.db, "update runs set status=?,finished_at=?,error=? where id=?", error ? "failed" : "done", now(), error ?? null, child.id); }
    recordSearchCites(p.app, p.rec.runId, answer, p.rec.spaceId);
    close(p);
  }
  ctx.signal.throwIfAborted();
  return answer;
}
registerHandler("pair-followup", async ctx => {
  const p = pairForRun(ctx.app, ctx.run.parentId!);
  if (!p || p.stopped) return { quiet: true };
  const original = String(ctx.run.input.answer);
  const timer = setTimeout(() => { failed(p, "补答超过时限"); p.controller.abort(); }, budget(p) * 1000);
  try {
    const answer = await revise(p, { ...ctx, signal: AbortSignal.any([ctx.signal, p.controller.signal]) }, original);
    if (answer === original || p.stopped || p.controller.signal.aborted) return { quiet: true };
    const { deliverToThread, replyAddress } = await import("../../../kernel/agent/session/inbox.ts");
    saveSummary(p);
    ctx.output({ pairing: pairMeta(p) });
    await deliverToThread(ctx.app, p.rec.conversationId, answer, { runId: ctx.run.id, pairing: pairMeta(p), replyTo: p.messages.map(m => m.id), pairFollowup: true, ...replyAddress(p.messages) });
    return { answer };
  } catch (e) { failed(p, (e as Error).message); return { quiet: true }; }
  finally { clearTimeout(timer); close(p); }
});
