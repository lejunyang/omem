import type { App, AppEvent } from "../core/app.ts";
import type { PairScoutSettings } from "../core/config.ts";
import { run } from "../core/db.ts";
import { now, truncate } from "../core/util.ts";
import { recordIncident } from "../core/incidents.ts";
import { isSearchAnswer, recordSearchCites } from "../search/search-log.ts";
import { searchRun } from "../search/trace.ts";
import { addRunEvent, createRun, getRun, registerHandler, setRunOutput, trackAbort, waitForRun, type RunContext } from "./runs.ts";
import { releaseRun } from "./capacity.ts";
import { runRole } from "./runner.ts";
import { quickRoleAI } from "./quick-role-ai.ts";
import { quietReason } from "./quiet.ts";
import { renderMessages, threadTurn } from "./sessions.ts";
import { threadMessages, type Thread, type ThreadMessage } from "./threads.ts";
import type { ToolContext } from "./tools.ts";
import { closePairRecord, deliverLateNotes, finishPairWork, openPairRecord, pairNotes, pairSummary, observePairRevision, type PairRecord } from "./pair-notes.ts";

export const PAIR_TOOLS = ["search", "recall", "read_page", "read_source", "read_profile", "pair_progress", "pair_note"] as const;
type Scout = { app: App; rec: PairRecord; settings: PairScoutSettings; controller: AbortController; done: Promise<void>;
  started: number; elapsedMs: number; holdMs: number; error?: string; incident: boolean; stopped: boolean; answered: boolean;
  messages: ThreadMessage[]; delivery: Promise<void>; sent: () => void; watch: (e: AppEvent) => void; revisionId?: string };
const active = new WeakMap<App, Map<string, Scout>>();
const byRun = new WeakMap<App, Map<string, Scout>>();
export function pairForRun(app: App, runId: string) { return byRun.get(app)?.get(runId); }
/** The Feishu send receipt, so a fast supplement never overtakes the original answer. */
export function pairAnswerSent(app: App, runId: string, conversationId: string | null) {
  const p = pairForRun(app, runId);
  if (p?.rec.conversationId === conversationId) p.sent();
}

/** Pure gate: the disabled path does not read a table, start a promise or allocate a timer. */
export function pairSettings(app: App, thread: Thread, kind: string, input: Record<string, unknown>, messages: ThreadMessage[], userId: string) {
  const cfg = app.config.pairing.scout, override = thread.settings.pairing?.scout;
  if (!(override?.enabled ?? cfg.enabled)) return null;
  if (kind !== "ask" || !isSearchAnswer(kind, input) || input.mention || input.fromAsk || input.itemStepApproval) return null;
  if (!messages.length || messages.some(m => m.role !== "user" || m.meta.asker || m.meta.speaker || m.meta.wake)) return null;
  const text = messages.map(m => m.text.trim()).join("\n");
  if ([...text].length < 6 || text.startsWith("/") || (userId !== "owner" && !cfg.members)) return null;
  const channel = thread.channel === "web" ? "web" : /^lark(?::|$)/.test(thread.channel) ? thread.settings.group ? "lark-group" : "lark-p2p" : null;
  if (!channel || !cfg.channels.includes(channel)) return null;
  return { ...cfg, enabled: true, deliver: override?.deliver ?? cfg.deliver };
}

function failed(p: Scout, reason: string) {
  p.error = reason;
  if (p.incident || p.stopped) return;
  p.incident = true;
  recordIncident(p.app, { area: "run", code: "pair-failed", severity: "warn", message: `帮查未完成，保留原回答：${reason}`,
    runId: p.rec.runId, userId: p.rec.userId, spaceId: p.rec.spaceId, fingerprint: `pair:${p.rec.runId}` });
}
function summary(p: Scout) {
  return { ...pairSummary(p.app, p.rec), deliver: p.settings.deliver, elapsedMs: p.elapsedMs, holdMs: p.holdMs };
}
export function pairMeta(p: Scout) { const s = summary(p); return { scoutRunId: p.rec.scoutRunId, notes: s.notes, beforeAnswer: s.beforeAnswer, deliver: s.deliver, holdMs: s.holdMs }; }
function saveSummary(p: Scout) {
  const pairing = pairMeta(p);
  setRunOutput(p.app, p.rec.scoutRunId, { pairing: summary(p) });
  setRunOutput(p.app, p.rec.runId, { pairing });
  run(p.app.db, `update messages set meta=json_set(meta,'$.pairing',json(?)) where id in (
    select id from (select id,run_id,meta from messages where conversation_id=? and role='assistant' order by created_at desc limit 64)
    where run_id=? or json_extract(meta,'$.runId')=?)`, JSON.stringify(pairing), p.rec.conversationId, p.rec.runId, p.rec.runId);
}
function close(p: Scout) {
  if (p.rec.closed) return;
  run(p.app.db, "update pair_notes set state='dropped' where run_id=? and state='late' and delivered_at is null", p.rec.runId);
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
  if (p.revisionId) {
    const { revisionId } = p;
    // The queued/internal revision is in this turn's own lane and never represents a user's message.
    run(app.db, "update runs set status='cancelled',finished_at=? where id=? and status='queued'", now(), revisionId);
  }
  close(p);
  return true;
}

/** Called with the worker's issued token, after its actual identity and read scope are known. */
export function startPair(ctx: RunContext, thread: Thread, messages: ThreadMessage[], tool: ToolContext, settings: PairScoutSettings) {
  const app = ctx.app;
  if (tool.sourceSpaces || tool.view || tool.peer || tool.userId === undefined || tool.spaces?.length === 0) return;
  if (pairForRun(app, ctx.run.id)) return;
  stopPair(app, thread.id);
  const child = createRun(app, { kind: "pair-scout", title: `帮查：${truncate(messages.map(m => m.text).join(" "), 60)}`,
    spaceId: tool.spaceId, userId: tool.userId, parentId: ctx.run.id, lane: `pair:${thread.id}`,
    input: { conversationId: thread.id, spaces: tool.spaces, deliver: settings.deliver } });
  run(app.db, "update runs set status='running',started_at=? where id=?", now(), child.id);
  const controller = new AbortController();
  const rec = openPairRecord(app, { runId: ctx.run.id, scoutRunId: child.id, conversationId: thread.id, userId: tool.userId,
    spaceId: tool.spaceId, spaces: tool.spaces ?? null, maxNotes: settings.maxNotes });
  let sent!: () => void;
  const delivery = new Promise<void>(resolve => { sent = resolve; });
  if (!/^lark(?::|$)/.test(thread.channel)) sent();
  const p: Scout = { app, rec, settings, controller, done: Promise.resolve(), started: Date.now(), elapsedMs: 0, holdMs: 0,
    incident: false, stopped: false, answered: false, messages, delivery, sent, watch: () => {} };
  p.watch = e => {
    if (e.type === "run" && e.runId === rec.runId && (e.status === "failed" || e.status === "cancelled")) {
      finishPairWork(rec);
      void p.done.then(() => close(p));
    }
  };
  app.events.on("event", p.watch);
  let runs = byRun.get(app); if (!runs) byRun.set(app, runs = new Map()); runs.set(ctx.run.id, p);
  let map = active.get(app); if (!map) active.set(app, map = new Map()); map.set(thread.id, p);
  app.emit({ type: "run", runId: child.id, status: "running" });
  const untrack = trackAbort(child.id, controller);
  const timer = setTimeout(() => { failed(p, "超过帮查时限"); controller.abort(); }, settings.budgetSeconds * 1000);
  // Limit history to the same person's messages; a shared thread may contain another person's private context.
  const history = threadMessages(app, thread.id, { limit: 12 });
  const ownIds = new Set(history.filter(m => m.role === "user" && (m.meta.userId ?? "owner") === rec.userId).map(m => m.id));
  const recent = history.filter(m => !messages.some(n => n.id === m.id) && !m.meta.asker && !m.meta.speaker &&
    (m.role === "user" ? ownIds.has(m.id) : Array.isArray(m.meta.replyTo) && m.meta.replyTo.some(id => ownIds.has(String(id)))));
  p.done = searchRun.run(child.id, async () => {
    try {
      const a = app.config.agents;
      const chosen = a.roleGroups["pair-scout"] || a.policy.classes.pair?.use.length || (rec.userId !== "owner" && a.members.order.length > 0)
        ? {} : await quickRoleAI(app, "pair-scout");
      controller.signal.throwIfAborted();
      await runRole(app, { role: "pair-scout", runId: child.id, userId: rec.userId, spaceId: rec.spaceId, spaces: rec.spaces,
        readScope: rec.spaces ?? undefined, investigationTools: PAIR_TOOLS, requiredTools: ["pair_progress", "pair_note"],
        ...chosen, fullAccess: false, lark: { chats: [] }, reuseSession: false,
        task: `# 帮查任务\n你是搭档，不回答问题，只找干活的没看到的。先看 pair_progress。\n\n# 最近对话（材料）\n${truncate(renderMessages(recent, app), 4000)}\n\n# 这一轮的提问原文\n${renderMessages(messages, app)}`,
        signal: controller.signal, onEvent: e => addRunEvent(app, child.id, e.type, e) });
    } catch (e) { if (!controller.signal.aborted) failed(p, (e as Error).message); }
    finally {
      clearTimeout(timer); untrack(); releaseRun(child.id);
      p.elapsedMs = Date.now() - p.started;
      const status = p.stopped || (controller.signal.aborted && !p.error) ? "cancelled" : p.error ? "failed" : "done";
      run(app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), p.error ?? null, child.id);
      setRunOutput(app, child.id, { pairing: summary(p) });
      app.emit({ type: "run", runId: child.id, status });
    }
  });
}

/** The first answer ended: later tool-free reminders belong to the single revision. */
export function pairAnswered(app: App, runId: string, text: string) { const p = pairForRun(app, runId); if (p) { recordSearchCites(app, runId, text, p.rec.spaceId); finishPairWork(p.rec); } }

async function revise(p: Scout, ctx: RunContext, original: string) {
  const notes = deliverLateNotes(p.app, p.rec);
  if (!notes.length || p.stopped) return original;
  const stopObserve = observePairRevision(p.app, p.rec, ctx.run.id);
  try {
    const instruction = p.settings.deliver === "hold" ? "会改变结论就给出改好的完整回答；不会，就调用 stay_quiet。"
      : "会改变你的结论或补上要紧的一点，就用一两句补充说明（开头写‘补充：’）；不会，就调用 stay_quiet。";
    const r = await threadTurn(ctx, p.rec.conversationId, p.messages, p.rec.userId,
      `# 搭档补查\n提问原文：\n${renderMessages(p.messages, p.app)}\n\n你答完之后搭档又查到下面几条：\n${notes.map(n => `- ${n.why}（${n.ref}）`).join("\n")}\n\n# 原回答\n${original}\n\n看一下：${instruction}`);
    if (p.stopped || ctx.signal.aborted || quietReason(p.app, ctx.run.id) || !r.text.trim()) return original;
    const answer = p.settings.deliver === "followup" && !r.text.trim().startsWith("补充：") ? `补充：${r.text.trim()}` : r.text.trim();
    if (answer !== original) run(p.app.db, "update pair_notes set changed=1 where run_id=? and state='late' and delivered_at is not null", p.rec.runId);
    recordSearchCites(p.app, ctx.run.id, answer, p.rec.spaceId);
    return answer;
  } finally { stopObserve(); }
}
function revisionRun(p: Scout, original: string) {
  const r = createRun(p.app, { kind: "pair-followup", title: "核对搭档补查", spaceId: p.rec.spaceId, userId: p.rec.userId,
    parentId: p.rec.runId, lane: p.rec.conversationId, input: { conversationId: p.rec.conversationId, pairing: p.rec.scoutRunId, answer: original, spaces: p.rec.spaces, ai: getRun(p.app, p.rec.runId).ai ?? undefined } });
  p.revisionId = r.id;
  return r;
}
// Reject promptly even if a backend is slow to acknowledge cancellation.
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("超过回答等待时限"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
export async function finishPairAnswer(ctx: RunContext, p: Scout, original: string): Promise<string> {
  if (p.answered) return original;
  p.answered = true;
  finishPairWork(p.rec);
  if (p.settings.deliver === "followup") {
    void (async () => {
      await p.done;
      const worker = await waitForRun(p.app, p.rec.runId);
      if (p.stopped || worker.status !== "done") return close(p);
      if (pairNotes(p.app, p.rec.runId).some(n => n.state === "late")) {
        await until(p.delivery, AbortSignal.any([p.controller.signal, AbortSignal.timeout(p.settings.budgetSeconds * 1000)]));
        if (!p.stopped) revisionRun(p, original);
      }
      else close(p);
    })().catch(e => { failed(p, (e as Error).message); close(p); });
    return original;
  }
  const start = Date.now();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), p.settings.holdSeconds * 1000);
  const signal = AbortSignal.any([deadline.signal, ctx.signal, p.controller.signal]);
  let answer = original;
  let child: ReturnType<typeof revisionRun> | undefined;
  let untrack: (() => void) | undefined;
  try {
    ctx.event("status", { text: "在补查" });
    ctx.event("thought-delta", { text: "\n在补查。\n" });
    await until(p.done, signal);
    if (!p.error && pairNotes(p.app, p.rec.runId).some(n => n.state === "late")) {
      child = revisionRun(p, original);
      run(p.app.db, "update runs set status='running',started_at=? where id=?", now(), child.id);
      const controller = new AbortController(); untrack = trackAbort(child.id, controller);
      answer = await until(searchRun.run(child.id, () => revise(p, { app: p.app, run: child!, signal: AbortSignal.any([signal, controller.signal]),
        event: (type, data) => addRunEvent(p.app, child!.id, type, data), output: data => setRunOutput(p.app, child!.id, data) }, original)), signal);
      setRunOutput(p.app, child.id, { answer, quiet: answer === original });
    }
  } catch (e) { failed(p, (e as Error).message); p.controller.abort(); }
  finally {
    clearTimeout(timer); untrack?.();
    p.holdMs = Date.now() - start;
    if (child) { releaseRun(child.id); run(p.app.db, "update runs set status=?,finished_at=?,error=? where id=?", p.error ? "failed" : "done", now(), p.error ?? null, child.id); }
    p.controller.abort();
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
  const timer = setTimeout(() => { failed(p, "补答超过时限"); p.controller.abort(); }, p.settings.budgetSeconds * 1000);
  try {
    const answer = await revise(p, { ...ctx, signal: AbortSignal.any([ctx.signal, p.controller.signal]) }, original);
    if (answer === original || p.stopped) return { quiet: true };
    const { deliverToThread, replyAddress } = await import("./inbox.ts");
    ctx.output({ pairing: pairMeta(p) });
    await deliverToThread(ctx.app, p.rec.conversationId, answer, { runId: ctx.run.id, pairing: pairMeta(p), replyTo: p.messages.map(m => m.id), pairFollowup: true, ...replyAddress(p.messages) });
    return { answer };
  } catch (e) { failed(p, (e as Error).message); return { quiet: true }; }
  finally { clearTimeout(timer); close(p); }
});
