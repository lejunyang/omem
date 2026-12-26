import type { App, AppEvent } from "../../../core/app.ts";
import type { PairWatchSettings } from "../../../core/config.ts";
import { run, dbTurn, dbLater } from "../../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { canAccessRun } from "../../../kernel/identity/permissions.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { createAsk, cancelAsk, registerAskHandler } from "../../../kernel/asks/asks.ts";
import { addRunEvent, cancelRun, createRun, getRun, setRunOutput, stopRequested, trackAbort } from "../../../kernel/agent/run/runs.ts";
import { releaseRun } from "../../../kernel/agent/backends/capacity.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { searchRun } from "../../../context/search/trace.ts";
import { bindPairReader, type PairRecord } from "./pair-notes.ts";
import { pairLooks, lookSummary, type PairLook, type PairLookInput } from "./pair-looks.ts";
import { PAIR_LABELS } from "./pair-labels.ts";
import { queueRunSteering } from "../../../kernel/agent/run/run-notes.ts";
import { renderMessages, steerLiveTurn } from "../../../kernel/agent/session/sessions.ts";
import type { ThreadMessage } from "../../../kernel/agent/session/threads.ts";
import { watchAI } from "./pair-watch-ai.ts";

export const WATCH_TOOLS = ["pair_progress", "search", "recall", "read_page", "read_source", "read_profile", "pair_look"] as const;
export type WatchClock = { now: () => number; timer: (fn: () => void, ms: number) => () => void };
const clocks = new WeakMap<App, WatchClock>();
const systemClock: WatchClock = { now: Date.now, timer(fn, ms) { const t = setTimeout(() => dbTurn(() => fn()), ms); return () => clearTimeout(t); } };
export const pairWatchClock = (app: App) => clocks.get(app) ?? systemClock;
export function setPairWatchClockForTests(app: App, clock?: WatchClock) { if (clock) clocks.set(app, clock); else clocks.delete(app); }
const watches = new WeakMap<App, Map<string, ReturnType<typeof startPairWatch>>>();

export function startPairWatch(app: App, rec: PairRecord, cfg: PairWatchSettings, messages: ThreadMessage[], recent: ThreadMessage[], updated: () => void) {
  const clock = pairWatchClock(app), started = clock.now();
  let stopped = false, busy = false, attempts = 0, lastAt: number | null = null;
  let current: { id: string; lookId: string; controller: AbortController } | undefined;
  let cancelTimer = () => {};
  const live = () => !stopped && rec.active && !rec.closed && !stopRequested(rec.runId);
  const rows = () => pairLooks(app, rec.runId);
  const summary = () => lookSummary(app, rec.runId);
  const meta = () => summary();
  const saveLook = async (id: string, elapsedMs?: number) => {
    const row = (await rows()).find(r => r.id === id)!;
    const child = await getRun(app, row.watch_run_id!);
    const previous = child.output.pairing as { watchElapsedMs?: number } | undefined;
    await setRunOutput(app, child.id, { pairing: { ...previous, ...await summary(),
      look: { ...row, signals: JSON.parse(row.signals), options: JSON.parse(row.options) },
      ...(elapsedMs === undefined ? {} : { watchElapsedMs: elapsedMs }) } });
  };
  const nudge = async (row: PairLook, owner = false) => {
    if (!live()) return "这一轮已结束，建议只保留记录。";
    const nudges = (await rows()).filter(r => r.verdict === "nudge" && (r.state === "queued" || r.delivered_at));
    const last = nudges.at(-1);
    const lookedBetween = !last || (await rows()).some(r => r.watch_run_id && r.look_no > last.look_no && r.look_no < row.look_no);
    if (!owner && (nudges.length >= 2 || !lookedBetween)) return "本轮提醒已满，或两条之间还没再看一次；只记录。";
    await run(app.db, "update pair_looks set state='queued' where id=?", row.id);
    const text = `${PAIR_LABELS.name} 看进展后的${owner ? "建议（本人选择照建议改）" : "建议（可以不采纳）"}：${row.text}\n建议：${row.suggestion}\n依据：${row.basis}`;
    rec.pending.push(queueRunSteering(app, rec.runId, text, async () => {
      if (!live()) return;
      await run(app.db, "update pair_looks set state='delivered',delivered_at=? where id=?", now(), row.id);
      await saveLook(row.id);
      updated();
    }));
    await saveLook(row.id);
    await steerLiveTurn(app, rec.conversationId);
    return "已排入 steering，确认送达才记送达时间。";
  };
  const askOwner = async (row: PairLook) => {
    if (!live() || !cfg.askOwner || (await rows()).some(r => r.ask_id)) return;
    if (!await canAccessRun(app, rec.userId, rec.runId, "runs.operate")) return;
    const options = JSON.parse(row.options) as { label: string; effect: string }[];
    const question = `${row.text}\n\n**现在**\n${options.map(o => `- **${o.label}**：${o.effect}`).join("\n")}\n\n**依据**\n${row.basis}\n\n继续会保持当前做法；照建议改会递入「${row.suggestion}」；停下只停止这一轮。`;
    const ask = await createAsk(app, { runId: rec.runId, conversationId: rec.conversationId, userId: rec.userId, question,
      options: PAIR_LABELS.watchChoices.map(label => ({ label })), allowText: false,
      context: { handler: "pair-watch-owner", notificationOnly: true, watchRun: rec.runId, lookId: row.id } });
    await run(app.db, "update pair_looks set ask_id=? where id=?", ask.id, row.id);
    await notify(app, { askId: ask.id, runId: rec.runId, userId: rec.userId, title: `${PAIR_LABELS.name}：请定这一轮的方向`, body: question, link: `#/ui/${ask.id}` });
  };
  const look = async (runId: string, input: PairLookInput) => {
    if (!live() || current?.id !== runId || current.controller.signal.aborted) throw new HttpError(409, "这一次看进展已结束");
    const changed = (await run(app.db, "update pair_looks set verdict=?,text=?,suggestion=?,basis=?,options=? where id=? and verdict is null",
      input.verdict, input.text, input.suggestion ?? "", input.basis ?? "",
      JSON.stringify(input.options ?? []), current.lookId)).changes;
    if (!changed) throw new HttpError(409, "这次已经交过结论");
    const row = (await rows()).find(r => r.id === current!.lookId)!;
    let result = "已记录，继续当前工作。";
    if (input.verdict === "nudge") result = await nudge(row);
    else if (input.verdict === "ask-owner") await askOwner(row);
    updated();
    return result;
  };
  rec.look = look;
  const close = async () => {
    if (stopped) return;
    stopped = true; cancelTimer(); current?.controller.abort();
    for (const r of await rows()) if (r.ask_id) await cancelAsk(app, r.ask_id, "这一轮已结束");
    app.events.off("event", watch);
    watches.get(app)?.delete(rec.runId);
  };
  const schedule = (at: number) => { cancelTimer(); cancelTimer = clock.timer(tick, Math.max(0, at - clock.now())); };
  const tick = () => {
    if (!live() || busy || attempts >= cfg.maxLooks) return;
    const progress = rec.progress.read(), elapsed = clock.now() - started;
    const signals = progress.signals ?? [], calls = progress.toolCalls ?? 0;
    if (lastAt !== null) {
      const next = lastAt + cfg.everyMinutes * 60_000;
      if (clock.now() < next) { schedule(next); return; }
    } else if (elapsed < cfg.afterMinutes * 60_000 && calls < cfg.afterToolCalls && (elapsed < 2 * 60_000 || signals.length === 0)) {
      const first = started + cfg.afterMinutes * 60_000;
      const planDue = progress.planAt == null ? first : Math.max(started + 2 * 60_000, progress.planAt + 5 * 60_000);
      schedule(Math.min(first, planDue, ...(elapsed < 2 * 60_000 ? [started + 2 * 60_000] : []))); return;
    }
    cancelTimer(); busy = true; attempts++; lastAt = clock.now();
    void dbTurn(() => runLook(elapsed, calls, signals)).catch(e => dbTurn(async () => {
      await addRunEvent(app, rec.runId, "status", { text: `${PAIR_LABELS.name} 看进展未完成：${truncate((e as Error).message, 200)}` });
    })).finally(() => {
      busy = false;
      if (live() && attempts < cfg.maxLooks) schedule(lastAt! + cfg.everyMinutes * 60_000);
    });
  };
  const runLook = async (elapsed: number, calls: number, signals: string[]) => {
    const id = newId("pl");
    await run(app.db, "insert into pair_looks(id,at,run_id,look_no,conversation_id,elapsed_ms,tool_calls,signals) values(?,?,?,?,?,?,?,?)",
      id, now(), rec.runId, attempts, rec.conversationId, elapsed, calls, JSON.stringify(signals));
    const chosen = await watchAI(app, (await getRun(app, rec.runId)).ai, rec.userId);
    if ("skip" in chosen) {
      await run(app.db, "update pair_looks set skip_reason=?,skip_detail=? where id=?", chosen.skip, chosen.reason, id);
      await addRunEvent(app, rec.runId, "status", { text: `${PAIR_LABELS.name} 跳过看进展：${chosen.reason}` });
      updated(); return;
    }
    if (!live()) return;
    const child = await createRun(app, { kind: "pair-watch", title: `${PAIR_LABELS.name} ${PAIR_LABELS.watch}：第 ${attempts} 次看进展`,
      parentId: rec.runId, spaceId: rec.spaceId, userId: rec.userId, lane: `pair:${rec.conversationId}`,
      input: { conversationId: rec.conversationId, spaces: rec.spaces, lookNo: attempts, elapsedMs: elapsed, toolCalls: calls, signals } });
    await run(app.db, "update pair_looks set watch_run_id=? where id=?", child.id, id);
    const controller = new AbortController(); current = { id: child.id, lookId: id, controller };
    bindPairReader(app, rec, child.id);
    const untrack = trackAbort(child.id, controller), at = clock.now();
    const timeout = clock.timer(() => controller.abort(), cfg.budgetSeconds * 1000);
    await run(app.db, "update runs set status='running',started_at=? where id=?", now(), child.id);
    await app.emit({ type: "run", runId: child.id, status: "running" });
    updated();
    let error: string | undefined;
    try {
      const previous = (await rows()).filter(r => r.verdict).map(r => `第 ${r.look_no} 次：${r.verdict}；${r.text}${r.suggestion ? `；建议：${r.suggestion}` : ""}`);
      const p = chosen.profile;
      await searchRun.run(child.id, async () => runRole(app, { role: "pair-watcher", runId: child.id, userId: rec.userId,
        spaceId: rec.spaceId, spaces: rec.spaces, readScope: rec.spaces ?? undefined,
        profileId: p.id, model: p.model, effort: p.effort, selectedProfile: p, fixedAI: true, ownAI: true, noQueue: true,
        fullAccess: false, lark: { chats: [] }, reuseSession: false, investigationTools: WATCH_TOOLS, requiredTools: ["pair_progress", "pair_look"],
        task: `# Pair 看进展（第 ${attempts} 次）\n先读 pair_progress，再交一次 pair_look。\n\n# 最近对话（材料）\n${truncate(await renderMessages(recent, app), 4000)}\n\n# 提问原文（材料）\n${await renderMessages(messages, app)}\n\n# 宿主进展信号（材料）\n已跑 ${Math.floor(elapsed / 1000)} 秒，调用了 ${calls} 次工具。\n${signals.join("\n") || "没有额外信号"}\n\n# 之前几次看的结论（材料）\n${previous.join("\n") || "这是第一次看"}`,
        signal: controller.signal, onEvent: e => dbLater(() => addRunEvent(app, child.id, e.type, e)) }));
      if (!controller.signal.aborted && !(await rows()).find(r => r.id === id)?.verdict) throw new Error("没有交进展结论");
    } catch (e) { if (!controller.signal.aborted) error = (e as Error).message; }
    finally {
      timeout(); untrack(); releaseRun(child.id);
      const status = stopped || !rec.active ? "cancelled" : controller.signal.aborted || error ? "failed" : "done";
      await saveLook(id, clock.now() - at);
      await run(app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), error ?? (status === "failed" ? "看进展超过时限" : null), child.id);
      current = undefined;
      if (!rec.closed) updated();
      await app.emit({ type: "run", runId: child.id, status });
    }
  };
  const answerOwner = async (lookId: string, choice: number) => {
    if (!live()) throw new HttpError(409, "这一轮已结束");
    const row = (await rows()).find(r => r.id === lookId);
    if (!row?.ask_id) throw new HttpError(404, "没有这次方向确认");
    await run(app.db, "update pair_looks set owner_choice=? where id=?", ["continue", "suggestion", "stop"][choice], row.id);
    await saveLook(row.id);
    if (choice === 1) await nudge(row, true);
    else if (choice === 2) await cancelRun(app, rec.runId);
    if (!rec.closed) updated();
  };
  const watch = (e: AppEvent) => { if (e.type === "run-event" && e.runId === rec.runId) tick(); };
  app.events.on("event", watch);
  let map = watches.get(app); if (!map) watches.set(app, map = new Map());
  const handle = { close, meta, look, answerOwner, live, userId: rec.userId };
  map.set(rec.runId, handle);
  schedule(started + 2 * 60_000);
  return handle;
}
registerAskHandler("pair-watch-owner", async (app, ask, ctx) => {
  await watches.get(app)?.get(String(ctx.watchRun))?.answerOwner(String(ctx.lookId), ask.choice!);
}, async (app, ask, ctx, by, answer) => {
  const watch = watches.get(app)?.get(String(ctx.watchRun));
  if (!watch?.live() || !ask.runId || ask.runId !== ctx.watchRun) throw new HttpError(409, "这一轮已结束");
  if (by !== watch.userId || by !== ask.userId || !await canAccessRun(app, by, ask.runId, "runs.operate"))
    throw new HttpError(403, "只有仍能操作这一轮的发起人能决定方向");
  if (answer.choice === null || answer.choice < 0 || answer.choice > 2) throw new HttpError(400, "请选择继续、照建议改或停下");
});
