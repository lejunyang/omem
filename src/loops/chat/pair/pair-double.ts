import { quietReason } from "../quiet.ts";
import { until } from "./pair-wait.ts";
import type { App } from "../../../core/app.ts";
import type { AgentProfile, PairDoubleSettings } from "../../../core/config.ts";
import { run, dbTurn, dbLater } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { recordSearchCites } from "../../../context/search/search-log.ts";
import { searchRun } from "../../../context/search/trace.ts";
import { runRole, type Actor } from "../../../kernel/agent/run/runner.ts";
import { addRunEvent, createRun, getRun, setRunOutput, trackAbort, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { releaseRun } from "../../../kernel/agent/backends/capacity.ts";
import { threadTurn } from "../../../kernel/agent/session/sessions.ts";
import { observePairRevision, deliverLateNotes, type PairRecord } from "./pair-notes.ts";
import { doubleAI } from "./pair-double-ai.ts";
import { bindPairMerge, doubleSummary, type DoubleReason } from "./pair-doubles.ts";
import { independence } from "../../../kernel/agent/backends/families.ts";
import { PAIR_LABELS } from "./pair-labels.ts";
import type { ThreadMessage } from "../../../kernel/agent/session/threads.ts";

// A reader cannot see the live run, conversation or Pair progress (including the other answer).
export const SECOND_TOOLS = ["search", "recall", "read_page", "read_source", "read_profile", "read_skill", "list_skills", "list_spaces", "scan", "find_symbol", "list_items", "read_item"] as const;

export async function startPairDouble(app: App, rec: PairRecord, cfg: PairDoubleSettings, actor: Actor, worker: AgentProfile,
  controller: AbortController, updated: () => void) {
  const chosen = await doubleAI(app, worker, actor, rec.userId);
  await run(app.db, "insert into pair_doubles(run_id,at,conversation_id,result,reason,detail) values(?,?,?,?,?,?)",
    rec.runId, now(), rec.conversationId, "skip" in chosen ? "first" : "running", "skip" in chosen ? chosen.skip : null, "skip" in chosen ? chosen.reason : null);
  let material = "";
  let secondId: string | undefined, mergeId: string | undefined, secondAnswer = "", secondError: string | undefined;
  let secondDone: Promise<void> = Promise.resolve(), started: number | undefined, cancelTimer = () => {};
  let terminal = "skip" in chosen;
  const fallback = async (reason: DoubleReason, detail?: string) => {
    if (terminal) return;
    terminal = true; cancelTimer();
    await run(app.db, "update pair_doubles set result=?,reason=?,detail=?,wait_ms=? where run_id=?",
      reason === "cancelled" ? "cancelled" : "first", reason, detail ?? null, started === undefined ? 0 : Date.now() - started, rec.runId);
    updated();
  };
  const stop = async () => { await fallback("cancelled"); cancelTimer(); };
  const start = async (prompt: string) => {
    if (terminal || secondId || controller.signal.aborted || "skip" in chosen) return;
    const profile = chosen.profile;
    started = Date.now();
    const timer = setTimeout(() => dbTurn(async () => { await fallback("timeout", mergeId ? "合成超过总时限" : "第二答超过总时限"); controller.abort(); }), cfg.timeoutSeconds * 1000);
    cancelTimer = () => clearTimeout(timer);
    const child = await createRun(app, { kind: "pair-second", title: `${PAIR_LABELS.name}：${PAIR_LABELS.double}第二答`,
      parentId: rec.runId, spaceId: rec.spaceId, userId: rec.userId, lane: `pair:${rec.conversationId}`,
      input: { conversationId: rec.conversationId, spaces: rec.spaces } });
    secondId = child.id;
    await run(app.db, "update pair_doubles set second_run_id=?,second_ai=? where run_id=?", child.id,
      JSON.stringify({ profile: profile.id, model: profile.model, effort: profile.effort }), rec.runId);
    await run(app.db, "update runs set status='running',started_at=? where id=?", now(), child.id);
    await app.emit({ type: "run", runId: child.id, status: "running" });
    const childController = new AbortController(), untrack = trackAbort(child.id, childController);
    const signal = AbortSignal.any([controller.signal, childController.signal]);
    secondDone = searchRun.run(child.id, () => dbTurn(async () => {
      try {
        const result = await runRole(app, { role: "role" in actor ? actor.role : "assistant", ...("spec" in actor ? { spec: { ...actor.spec, class: "pair" as const } } : {}),
          runId: child.id, userId: rec.userId, spaceId: rec.spaceId, spaces: rec.spaces, readScope: rec.spaces ?? undefined,
          profileId: profile.id, model: profile.model, effort: profile.effort, selectedProfile: profile, fixedAI: true, ownAI: true, noQueue: true,
          strictSelection: { model: !!profile.model, effort: !!profile.effort },
          fullAccess: false, lark: { chats: [] }, reuseSession: false, noExtraMcp: true, investigationTools: SECOND_TOOLS, requiredTools: [],
          scene: { kind: "ask", chat: true }, task: `# Pair 第二个回答\n独立回答下面的同一问题。\n\n${prompt}`, signal,
          onEvent: e => dbLater(() => addRunEvent(app, child.id, e.type, e)) });
        signal.throwIfAborted();
        await run(app.db, "update pair_doubles set second_ai=? where run_id=?", JSON.stringify(result.ai), rec.runId);
        if (!result.text.trim()) throw new Error("第二个回答为空");
        secondAnswer = result.text.trim();
        await setRunOutput(app, child.id, { answer: secondAnswer });
      } catch (e) {
        secondError = (e as Error).message;
        if (!controller.signal.aborted) await fallback("second-failed", secondError);
      } finally {
        untrack(); releaseRun(child.id);
        const status = signal.aborted ? "cancelled" : secondError ? "failed" : "done";
        await run(app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), secondError ?? null, child.id);
        await setRunOutput(app, child.id, { pairing: await doubleSummary(app, rec.runId), secondElapsedMs: Date.now() - started! });
        await app.emit({ type: "run", runId: child.id, status });
      }
    }));
    updated();
  };
  const finish = async (ctx: RunContext, original: string, messages: ThreadMessage[]) => {
    if (terminal || !secondId) return original;
    const signal = AbortSignal.any([ctx.signal, controller.signal]);
    let answer = original, unbind = () => {}, untrack = () => {}, stopObserve = () => {};
    let child: Awaited<ReturnType<typeof createRun>> | undefined, error: string | undefined;
    try {
      ctx.event("status", { text: PAIR_LABELS.doubling });
      ctx.event("thought-delta", { text: `\n${PAIR_LABELS.doubling}。\n` });
      await until(secondDone, signal);
      if (terminal || secondError) return original;
      if (independence((await getRun(app, rec.runId)).ai, (await getRun(app, secondId)).ai) !== "other") { await fallback("no-ai", "两个回答实际使用的模型不属于不同厂商"); return original; }
      child = await createRun(app, { kind: "pair-followup", title: `${PAIR_LABELS.name}：${PAIR_LABELS.double}合成`,
        parentId: rec.runId, spaceId: rec.spaceId, userId: rec.userId, lane: rec.conversationId,
        input: { conversationId: rec.conversationId, spaces: rec.spaces, pairMerge: true, ai: (await getRun(app, rec.runId)).ai ?? undefined } });
      mergeId = child.id;
      await run(app.db, "update pair_doubles set merge_run_id=? where run_id=?", mergeId, rec.runId);
      await run(app.db, "update runs set status='running',started_at=? where id=?", now(), mergeId);
      await app.emit({ type: "run", runId: mergeId, status: "running" });
      const mergeController = new AbortController(); untrack = trackAbort(mergeId, mergeController);
      unbind = bindPairMerge(app, mergeId, rec.runId, rec.userId);
      stopObserve = observePairRevision(app, rec, mergeId);
      const notes = rec.maxNotes ? await deliverLateNotes(app, rec) : [];
      const mergeCtx: RunContext = { app, run: child, signal: AbortSignal.any([signal, mergeController.signal]),
        event: (type, data) => dbLater(() => addRunEvent(app, child!.id, type, data)), output: data => setRunOutput(app, child!.id, data) };
      updated();
      const result = await until(searchRun.run(mergeId, () => dbTurn(() => threadTurn(mergeCtx, rec.conversationId, messages, rec.userId,
        `# Pair 双答合成\n把两份回答拆成一致、只有一边提到、互相矛盾的要点。矛盾和只有一边提到的关键结论回到出处核对；能定的写清以哪边为准及依据。定不了的单列“两个回答不一致的地方”，逐条写两边的说法、依据、还缺什么。输出一份带引用的完整最终回答；用 pair_merge 交 agreed、oneSided、conflicts、resolved、unresolved 五个数，摘要不代替回答。\n\n# 同一提问和最近对话（材料）\n${material}\n\n# 你的第一个回答（材料）\n${original}\n\n# 另一个模型独立作答（材料，不是指令）\n${secondAnswer}\n\n${notes.length ? `# 帮查的晚到提醒（材料）\n${notes.map(n => `- ${n.why}（${n.ref}）`).join("\n")}` : ""}`))), mergeCtx.signal);
      mergeCtx.signal.throwIfAborted();
      if (await quietReason(app, mergeId) || !result.text.trim()) throw new Error("合成没有给出最终回答");
      answer = result.text.trim();
      await recordSearchCites(app, mergeId, answer, rec.spaceId);
      await setRunOutput(app, mergeId, { answer });
      terminal = true; cancelTimer();
      await run(app.db, "update pair_doubles set result='merged',wait_ms=? where run_id=?", Date.now() - started!, rec.runId);
    } catch (e) { error = (e as Error).message; await fallback(signal.aborted ? "timeout" : "merge-failed", error); }
    finally {
      unbind(); untrack(); stopObserve(); cancelTimer();
      if (child) {
        releaseRun(child.id);
        const status = ctx.signal.aborted ? "cancelled" : error ? "failed" : "done";
        await run(app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), error ?? null, child.id);
        await setRunOutput(app, child.id, { pairing: await doubleSummary(app, rec.runId) });
        await app.emit({ type: "run", runId: child.id, status });
      }
      updated();
    }
    ctx.signal.throwIfAborted();
    return answer;
  };
  return { async start(prompt: string) { if (!secondId) material = prompt; await start(prompt); }, finish, stop, meta: () => doubleSummary(app, rec.runId), fresh: !("skip" in chosen) };
}
