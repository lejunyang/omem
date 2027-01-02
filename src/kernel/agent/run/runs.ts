import { seqFilter } from "../../../core/seq.ts";
import { cancelBrowserRun } from "../../../adapters/remote/bridge/browser-bridge.ts";
import { cancelBoard, maintainBoards, settleBoardRun } from "../../../context/work/work-board.ts";
import { releaseRun } from "../backends/capacity.ts";
import { finishCodeAssistantTurn, trySettleCodeChain } from "../../../loops/coding/tasks/code-chain.ts";
import { timed } from "../../base/diagnostics/loop-monitor.ts";
import { BACKUP_RUNS, backupOnly, relayOnly } from "../../base/node-mode.ts";
import { RunSetupError, runSetupFault } from "../../runs/run-setup.ts";
import { isAgentRunError, MemberLoginError } from "../types.ts";
import { SandboxStartError } from "../sandbox/sandbox.ts";
import { recordRunStart } from "./run-scope.ts";
import type { App } from "../../../core/app.ts";
import { enqueuePluginEvent } from "../../modules/plugins/hooks/event-store.ts";
import { all, one, run, tx, withinTx, dbTurn, oneAtATime, dbLater, dbStart, dbEvent, dbAfter } from "../../../core/db.ts";
import { HttpError, json, newId, now, localStamp } from "../../../core/util.ts";
import { scopeFor, userName } from "../../../core/users.ts";
import { defaultRunSpaces, releaseAssignment, runUser } from "../../identity/run-subjects.ts";
import { isOwner } from "../../identity/permissions.ts";
export { runUser } from "../../identity/run-subjects.ts";
import { triggerFor, type RunTrigger } from "../../runs/run-trigger.ts";
import { offerReviewPublish } from "../../../loops/coding/review/review-sync.ts";
import { emitOmem, runOutputFacts } from "../../../loops/rules/omem-events.ts";
import { beginSearchLog, finishSearchLog } from "../../../context/search/search-log.ts";
import { searchRun } from "../../../context/search/trace.ts";
import { readingForRun } from "../../identity/visibility/private.ts";
import { ANSWER_PRIORITY, setDefaultAiPriority } from "../ai/ai-rate-limit.ts";
import { disabledRunModule, hasDisabledRuns, handlers, type RunContext } from "../../runs/handlers.ts";
import type { RunKind } from "./run-kinds.ts";
import { type Run, type Row, toRun, getRun } from "../runs/read.ts";
import { flushRunText, addRunEvent, forgetRunSequence } from "../runs/events.ts";
import { keyWaitReason } from "../runs/key-wait.ts";
import { waitingPages, writesPage } from "../runs/pages.ts";
import { withDefaultChannels } from "../../channels/points.ts";
import { withOutputs } from "../answer/check/running.ts";
import { settleCarried } from "../../base/diagnostics/injection-uses.ts";

export { registerHandler, type RunContext, type RunHandler } from "../../runs/handlers.ts";
export type { RunKind } from "./run-kinds.ts";
export { type RunStatus, type Run, queuedInLane, runsInLane, getRun, reviewRounds, listRuns, runAis, countRuns, shownRun } from "../runs/read.ts";
export { flushRunText, addRunEvent, runEvents } from "../runs/events.ts";

/** A short delay (a conversation burst) should not wait for the queue's two-second poll.
 * Beyond Node's timer range the poll is enough: an overflowing timer fires in 1 ms. */
function kickWhenDue(app: App, notBefore: string) {
  const delay = Math.max(0, Date.parse(notBefore) - Date.now()) + 20;
  if (delay <= 2_147_483_647) setTimeout(() => dbEvent(() => kick(app)), delay).unref();
}

export async function createRun(
  app: App,
  input: {
    kind: RunKind;
    spaceId?: string | null;
    title: string;
    input?: Record<string, unknown>;
    parentId?: string | null;
    /** Runs sharing a lane (a conversation thread) run one at a time, in order. */
    lane?: string | null;
    /** Do not start before this time (lets a burst of messages merge into one run). */
    notBefore?: string | null;
    /** Worked on by whoever makes it, from now: the queue never has it, so that no worker starts it as well. */
    taken?: boolean;
    /** Who asked for it (for per-user history and limits). */
    userId: string;
    /** How it came about and who was behind it; left out, read from the input or taken over from the parent run (core/run-trigger.ts). */
    trigger?: RunTrigger | null;
  },
) {
  const { userId } = input;
  if (typeof userId !== "string" || !userId.trim()) throw new HttpError(400, "创建运行需要明确发起人");
  if (relayOnly(app)) throw new HttpError(409, "这台处于纯中继模式，不能在本机发起任务");
  const id = newId("r");
  // Snapshot the maximum readable scope before the worker or a child can run.
  const asked = Array.isArray(input.input?.spaces) ? (input.input!.spaces as string[]) : null;
  const allowed = await scopeFor(app, userId, asked);
  const scope = asked === null ? await defaultRunSpaces(app, allowed) : allowed;
  const trigger = await triggerFor(app, input), at = now();
  await run(
    app.db,
    "insert into runs(id,kind,space_id,status,title,input,parent_id,created_at,started_at,lane,not_before,user_id,beneficiary_id,identity_id,scope,trigger,trigger_by) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id,
    input.kind,
    input.spaceId ?? null,
    input.taken ? "running" : "queued",
    input.title,
    JSON.stringify(input.input ?? {}),
    input.parentId ?? null,
    at,
    input.taken ? at : null,
    input.lane ?? null,
    input.notBefore ?? null,
    userId,
    userId,
    userId,
    scope === null ? null : JSON.stringify(scope),
    trigger ? JSON.stringify(trigger) : null,
    trigger?.by?.key ?? null,
  );
  await app.emit({ type: "run", runId: id, status: "queued" });
  if (!input.taken) queueMicrotask(() => dbEvent(() => kick(app)));
  if (input.notBefore) kickWhenDue(app, input.notBefore);
  return getRun(app, id);
}

/**
 * Resume a first round waiting for its design, or one that stopped during checkout.
 * The earlier handler must release this id before a failed or cancelled run can be taken again.
 */
export async function requeueRun(app: App, id: string, output: Record<string, unknown> = {}, expected: "done" | "failed" | "cancelled" = "done"): Promise<boolean> {
  if (expected !== "done" && controllers.has(id)) return false;
  const changed = (await run(app.db, "update runs set status = 'queued', started_at = null, finished_at = null, error = null where id = ? and status = ?", id, expected)).changes === 1;
  if (!changed) return false;
  if (Object.keys(output).length) await setRunOutput(app, id, output);
  await app.emit({ type: "run", runId: id, status: "queued" });
  queueMicrotask(() => dbEvent(() => kick(app)));
  return true;
}

/**
 * A coding round marked failed only because none of its review checks could run (review-chain: “评审没有
 *完成”): its code was finished, so once a retried review comes through it is done again and can be confirmed.
 */
export async function reviveReviewedRun(app: App, id: string): Promise<boolean> {
  const changed = (await run(app.db, "update runs set status = 'done', error = null where id = ? and status = 'failed' and error like ?", id, "评审没有完成%")).changes === 1;
  if (changed) await app.emit({ type: "run", runId: id, status: "done" });
  return changed;
}

export async function updateQueuedRun(app: App, id: string, patch: { input?: Record<string, unknown>; notBefore?: string; title?: string }) {
  const changed = (await run(
    app.db,
    "update runs set input = coalesce(?, input), not_before = coalesce(?, not_before), title = coalesce(?, title) where id = ? and status = 'queued'",
    patch.input ? JSON.stringify(patch.input) : null,
    patch.notBefore ?? null,
    patch.title ?? null,
    id,
  )).changes;
  if (changed && patch.notBefore) kickWhenDue(app, patch.notBefore);
  return changed === 1;
}

export async function setRunOutput(app: App, id: string, output: Record<string, unknown>) {
  async function write() {
    const prev = (await getRun(app, id)).output;
    await run(app.db, "update runs set output = ? where id = ?", JSON.stringify({ ...prev, ...output }), id);
    if (!("appliedAt" in output || "discardedAt" in output || "reviewStage" in output)) return null;
    const facts = await runOutputFacts(app, id, prev, output);
    if (facts?.type === "review.done") {
      await offerReviewPublish(app, id);
      const lead = output.reviewLead as { verdict?: string } | undefined;
      await enqueuePluginEvent(app, "review.finished", facts.space ?? null, async () => ({
        userId: await runUser(app, id), entity: { kind: "run", id }, actor: { kind: "host" },
        data: { runId: id, verdict: facts.status || lead?.verdict, findingCount: facts.newFindings ?? 0 },
      }));
    }
    return facts;
  }
  const facts = output.reviewStage === "done" ? await withinTx(app.db, write) : await write();
  if (facts) await emitOmem(app, facts);
}

// ---- queue --------------------------------------------------------------

/** Ask the worker to put this same durable run back in the queue, without occupying a slot. */
export class ResumeRunAt extends Error {
  at: string;
  wait?: { input: Record<string, unknown>; ready: () => boolean | Promise<boolean> };
  constructor(at: number, wait?: ResumeRunAt["wait"]) {
    super("等待下一次检查");
    this.at = new Date(at).toISOString();
    this.wait = wait;
  }
}
/** The account login may succeed while this attempt is returning to the queue. */
export class ResumeAfterAiLogin extends ResumeRunAt {}
export class ResumeAfterSendBudget extends ResumeRunAt {}
const controllers = new Map<string, AbortController>();
/**
 * Kinds that may be someone's answer: a conversation turn that a person's own message started (an
 * owner's, a member's, a colleague's asking the bot) says so in its input (`answer`, inbox.ts queueTurn).
 * Those nobody waits on — a wake-up, a 持续跟进 signal, 有人找你, a rule's or a meeting's run — are
 * background work, started before the rest of it.
 */
const PERSONAL = new Set<string>(["ask", "agent", "first-look"]);
/** Someone always waits on these: a front reply to a person's new message, the tab plan the owner asked for. */
const ALWAYS_ANSWER = new Set<string>(["front", "tab-plan"]);
/** Kinds a person may wait on: the stall watchdog and quiet endings go by the kind, whoever started the run. */
const INTERACTIVE = new Set<string>([...PERSONAL, ...ALWAYS_ANSWER]);
export const isInteractiveKind = (kind: string) => INTERACTIVE.has(kind);
/** Someone is waiting on this run: it takes a conversation slot of its person, the rest is background work. */
export const isAnswer = (r: { kind: string; input: Record<string, unknown> }) =>
  ALWAYS_ANSWER.has(r.kind) || (PERSONAL.has(r.kind) && r.input.answer === true);
/** `isAnswer` for a row of the runs table (input still JSON text). */
export const rowAnswer = (r: { kind: string; input: string }) =>
  ALWAYS_ANSWER.has(r.kind) || (PERSONAL.has(r.kind) && json<Record<string, unknown>>(r.input, {}).answer === true);
/** `isAnswer` in SQL, for the runs table (`t`: its alias with the dot). JSON true reads as 1, a string never equals it. */
const answerSql = (t = "") =>
  `(${t}kind in (${inList(ALWAYS_ANSWER)}) or (${t}kind in (${inList(PERSONAL)}) and coalesce(json_extract(${t}input, '$.answer'), 0) = 1))`;
/**
 * Runs of this process someone is waiting on now: the answers, a colleague's question to the bot (guest)
 * and the owner's command in a private chat (lark-command), which keep their background slots; a turn
 * that took in a person's words mid-turn (steer.ts noteAnswering); one consulted for an answer (consult.ts).
 * Their requests go first in an API key's minute queue (ai-rate-limit.ts, ai-relay.ts).
 */
const answering = new Set<string>();
const WAITED_KINDS = new Set<string>(["guest", "lark-command"]);
/**
 * Someone is there for this run now: an answer, a colleague's question, a command. Only such a run asks a
 * person to do something on the spot (log in to an AI account, accounts/member-run-ai.ts); background work
 * — scheduled, a follow-up, a rule's, an earlier turn's child — never does.
 */
export const someoneWaits = (r: { kind: string; input: string }) => rowAnswer(r) || WAITED_KINDS.has(r.kind);
export async function someoneWaitsOn(app: App, runId: string | null | undefined) {
  const r = runId ? await one<{ kind: string; input: string }>(app.db, "select kind, input from runs where id = ?", runId) : undefined;
  return !!r && someoneWaits(r);
}
export const answeringNow = (runId: string | null | undefined) => !!runId && answering.has(runId);
/** A running run of this process now answers someone (a person's words were handed to it mid-turn). */
export function noteAnswering(runId: string) {
  if (controllers.has(runId)) answering.add(runId);
}
/** A run outside the queue (consult.ts) answers someone while it works; returns the undo. */
export function holdAnswering(runId: string) {
  answering.add(runId);
  return () => { answering.delete(runId); };
}
// Model calls made while a run someone waits on works (its tool calls, choosers, recall) go first too.
setDefaultAiPriority(() => answering.has(searchRun.getStore() ?? "") ? ANSWER_PRIORITY : 0);
/**
 * The bulk digest of stored material (digest.ts: grading and distilling batch after batch) gets
 * slots of its own: new material (ingest), the heartbeat and other background work keep theirs and
 * are never queued behind a long digest batch. A third as many as the background slots, at least
 * one — several jobs (a grading pass over every space) move together instead of one batch at a
 * time, and which account each batch lands on is the model slots' business (capacity.ts: a role's
 * default model first, its other backends when that one is full).
 * A correction sweep also uses these slots: it waits for checked writing runs in the background
 * class, so it must not occupy their last slot when background concurrency is one.
 */
const BULK = new Set<string>(["digest", "triage", "wiki-sweep"]);
export const bulkSlots = (app: App) => Math.max(1, Math.floor(app.config.concurrency / 3));
/**
 * A wake's checks of its script (loops/supervise/script-wake.ts): seconds each and no model, but due every
 * few minutes. Slots of their own, so long background work never holds up a watch, nor a slow script that work.
 */
const CHECK_SLOTS = 3;
const checkSql = (t = "") => `(${t}kind = 'wake' and json_extract(${t}input, '$.onScript') is not null)`;
type Cls = "interactive" | "background" | "bulk" | "check";
/** Answers take the conversation slots; everything else the background (or bulk) ones, whatever its kind. */
const classOf = (r: { kind: string; input: string }): Cls => (rowAnswer(r) ? "interactive" : BULK.has(r.kind) ? "bulk" : r.kind === "wake" && json<Record<string, unknown>>(r.input, {}).onScript ? "check" : "background");
/**
 * `interactiveConcurrency` is each person's: one person's long conversations never hold up another's.
 * All of them together stop at a few people's worth, which only protects the machine (each backend
 * and model has its own limits, capacity.ts).
 */
const INTERACTIVE_TOTAL_PEOPLE = 3;
const limitOf = (app: App, cls: Cls) => (cls === "interactive" ? app.config.interactiveConcurrency * INTERACTIVE_TOTAL_PEOPLE : cls === "bulk" ? bulkSlots(app) : cls === "check" ? CHECK_SLOTS : app.config.concurrency);
function inList(s: ReadonlySet<string>) { return [...s].map((k) => `'${k}'`).join(","); }
// Older child runs may only carry a parent. Resolve them the same way as their handler.
const personOf = async (app: App, row: Pick<Row, "id" | "user_id">) => row.user_id ?? await runUser(app, row.id);
const runningFor = async (app: App, userId: string) => (await seqFilter(await all<Pick<Row, "id" | "user_id">>(app.db,
  `select id,user_id from runs where status = 'running' and ${answerSql()} and (user_id = ? or user_id is null)`, userId), async row => await personOf(app, row) === userId)).length;
/** Coding rounds and branch reviews of one member at a time (`agents.capacity.codePerMember`): their next ones wait, everyone else's go on. The owner has no limit. */
const codeSlot = `(q.kind != 'code' or exists (select 1 from users u where u.id = q.user_id and u.role = 'owner')
  or (select count(*) from runs mine where mine.status = 'running' and mine.kind = 'code' and mine.user_id = q.user_id) < ?)`;
/** Answers this worker runs, by person: like `active`, what decides whether one more may start. */
const activeBy = new Map<string, number>();
const classSql = (cls: Cls, t = "") => (cls === "interactive" ? answerSql(t) : cls === "bulk" ? `${t}kind in (${inList(BULK)})` : cls === "check" ? checkSql(t) : `not ${answerSql(t)} and ${t}kind not in (${inList(BULK)}) and not ${checkSql(t)}`);
/** Where a queued run stands in its class: answers, then the runs a person may have been waiting on (a wake-up, a 持续跟进 turn), then the rest, the pages of a writing batch last. */
const rankSql = (t = "") => `case when ${answerSql(t)} then 0 when ${t}kind in (${inList(PERSONAL)}) then 1 when ${t}kind = 'wiki-write' and exists (select 1 from runs b where b.id = ${t}parent_id and b.kind = 'distill') then 3 else 2 end`;
const active: Record<Cls, number> = { interactive: 0, background: 0, bulk: 0, check: 0 };
let started = false;
/** What a restart cut off is being put back in the queue: a run begun meanwhile would be taken for one of them. */
let recovering = false;
/** Last activity (run event / output) per live run; watchdog fails interactive
 *  runs silent for too long, so a dead agent process cannot wedge a whole
 *  conversation lane (later messages queue forever and never get answered). */
const heartbeats = new Map<string, number>();
const INTERACTIVE_STALL_MS = 30 * 60_000;

/**
 * The service is stopping (a restart, an upgrade): runs that fail from now on failed because their
 * agent sessions are being closed, not on their own. They stay running, and the next start puts them
 * back in the queue like any run a restart cut off; nothing new starts meanwhile.
 */
let stopping = false;
export function stopWorker() {
  stopping = true;
}
export const isStopping = () => stopping;

/**
 * How long a run whose agent ended the turn by itself as cancelled, or whose agent process was killed
 * by a signal, waits before it counts as failed. A restart under pm2 signals the agent processes before
 * omem, one after another through the whole process tree, which takes seconds on a busy service: the
 * agent's end arrives before omem knows it is stopping, and the run would end up failed, or handed to
 * another backend with this one marked as broken, instead of being resumed after the restart.
 */
export const INTERRUPT_GRACE_MS = 8000;

/** An agent that ended its turn as cancelled by itself: wait (once per error) to see whether omem is stopping. */
export async function graceForInterrupt(error: unknown, signal?: AbortSignal) {
  const e = error as { interrupted?: boolean; graced?: boolean } | null;
  if (!e?.interrupted || e.graced || stopping || signal?.aborted) return;
  e.graced = true;
  await new Promise((ok) => setTimeout(ok, INTERRUPT_GRACE_MS).unref());
}

/** Before a backend is blamed for a failure and another takes over: whether it was omem stopping (the run then stays for the next start). */
export async function stoppedMeanwhile(error: unknown, signal?: AbortSignal) {
  await graceForInterrupt(error, signal);
  return stopping;
}

/** How long after it started an interrupted run still continues in its agent session. */
export const RESTART_RESUME_MS = 12 * 3600_000;

/**
 * Before a restart's interrupted runs are queued again: what each had written so far and, for a
 * recent one on an ACP agent, the session it was in. The session is kept from cleanup (ready -1,
 * its earlier state saved) until the run continues in it or ends (session-cleanup.ts).
 */
/** How many times this process marked restarted runs (session-cleanup.ts rescans for them when it changes). */
export const restartMarks = new WeakMap<App, number>();
export async function markRestarted(app: App) {
  restartMarks.set(app, (restartMarks.get(app) ?? 0) + 1);
  const cut =await all<{ id: string; kind: string; started_at: string | null }>(app.db, "select id, kind, started_at from runs where status = 'running' and json_extract(input,'$.boardDevice.mode') is not 'remote'");
  const recent = new Date(Date.now() - RESTART_RESUME_MS).toISOString();
  for (const r of cut) {
    const writes = (await one<{ n: number }>(app.db, "select count(*) n from run_events where run_id = ? and type = 'tool-write'", r.id))!.n;
    const sid = await one<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'session' order by seq desc limit 1", r.id);
    const sessionId = sid ? json<{ sessionId?: string }>(sid.data, {}).sessionId : undefined;
    const kept = r.kind !== "front" && sessionId && r.started_at && r.started_at >= recent
      ? await one<{ ready: number; profile_id: string | null; cwd: string }>(app.db, "select ready, profile_id, cwd from session_cleanup where session_id = ? and transport = 'acp' order by rowid desc limit 1", sessionId)
      : undefined;
    if (kept) await run(app.db, "update session_cleanup set ready = -1 where session_id = ? and transport = 'acp'", sessionId!);
    const note = { at: now(), writes, ...(kept ? { sessionId, profileId: kept.profile_id, cwd: kept.cwd, ready: kept.ready } : {}) };
    await run(app.db, "update runs set input = json_set(input, '$.restarted', json(?)) where id = ?", JSON.stringify(note), r.id);
  }
}

/** Reconcile durable waits and batches after a restart has put its interrupted runs back in the queue. */
const requeueHooks: ((app: App) => unknown)[] = [];
export function registerRequeueHook(fn: (app: App) => unknown) {
  requeueHooks.push(fn);
}

async function requeueCutOff(app: App) {
  // Channel adapters waiting for these answers belonged to the previous process.
  // The resumed handler must deliver its result itself, including turns still queued at restart.
  await run(app.db, `update runs set input = json_set(input, '$.recoverReply', json('true'))
    where kind in ('ask','front') and status in ('queued','running')
    and json_extract(input, '$.conversationId') in (select id from conversations where channel not in ('web','cli'))`);
  // Runs interrupted by a restart go back to the queue; handlers are written to be re-runnable.
  // Each is told it was cut off, and its agent session is kept so it continues there (runner.ts).
  await maintainBoards(app, true);
  await markRestarted(app);
  await run(app.db, "update runs set status = 'queued', started_at = null where status = 'running' and json_extract(input,'$.boardDevice.mode') is not 'remote'");
  for (const hook of requeueHooks) {
    try { await hook(app); } catch (e) { console.warn(`[omem] 重启后合并排队的运行失败：${(e as Error).message}`); }
  }
  // Include deferred runs and blocked lanes, even if the module is back on by the time they are due.
  if (hasDisabledRuns()) for (const row of await all<Pick<Row, "id" | "kind" | "input">>(app.db, "select id, kind, input from runs where status='queued'")) await cancelIfDisabled(app, row);
}

export async function startWorker(app: App) {
  if (started || relayOnly(app)) return;
  started = recovering = true;
  try { await requeueCutOff(app); } finally { recovering = false; }
  // Agent hosts still holding a turn wait for their run to take it back; those of runs that ended go (hosted.ts).
  const sweepHosts = () => void import("../host/hosted.ts").then(m => dbAfter(() => m.sweepAgentHosts(app))).catch(e => console.warn(`[omem] 清理 Agent 宿主失败：${(e as Error).message}`));
  sweepHosts();
  setInterval(() => { if (!stopping) sweepHosts(); }, 60_000).unref();
  void import("../sandbox/asset-access.ts").then(m => m.keepAccessSocket(app));
  setInterval(oneAtATime(() => timed("定时：运行队列", async () => { if (!stopping) await maintainBoards(app); await kick(app); })), 2000).unref();
  setInterval(() => {
    if (!stopping) void import("../session/inbox.ts").then(m => dbAfter(() => m.flushRecoveredReplies(app))).catch(e => console.warn(`[omem] 恢复会话回复失败：${(e as Error).message}`));
  }, 30_000).unref();
  setInterval(oneAtATime(async () => {
    await watchStalls(app);
    if (!stopping) void import("../session/sessions.ts").then(m => dbAfter(() => m.nudgeLiveTurns(app))).catch(e => console.warn(`[omem] 提醒会话汇报进展失败：${(e as Error).message}`));
  }), 60_000).unref();
  await kick(app);
}

/**
 * Why a queued run has not started, or that a running one waits in its API key's minute queue. The first is omem's own queue: the backend and model are chosen
 * only when the run starts. A backend's own queue (a provider queue) shows inside a running run.
 */
export async function queueReason(app: App, r: Run): Promise<string | null> {
  if (r.status === "running") return keyWaitReason(r.id);
  if (r.status !== "queued") return null;
  const row = await one<Row>(app.db, "select * from runs where id = ?", r.id);
  if (!row) return null;
  const end = r.kind === "wake" ? (r.input as import("../../../loops/supervise/wakes.ts").WakeInput).onRunEnd : undefined;
  if (end && end.expiresAt > now() && await one(app.db, "select 1 from runs where id = ? and status in ('queued','running')", end.runId)) return (r.input as import("../../../loops/supervise/wakes.ts").WakeInput).childReport ? `等交办它的那一轮 ${end.runId} 结束` : `等编码轮次 ${end.runId} 结束`;
  const login = r.input.aiLoginWait as import("../credentials/credential-wait.ts").AiLoginWait | undefined;
  if (login && !login.ready && row.not_before && row.not_before > now()) return "等待成员登录 " + login.name;
  if (row.not_before && row.not_before > now() && r.output.sendBudgetUntil === row.not_before) return "这一档今天的模型请求到上限了，零点后继续";
  if (!row.ai && row.not_before && row.not_before > now() && json<Record<string, unknown>>(row.output, {}).aiPolicyWaitUntil === null) return "AI 的并发名额已满，等有空位再继续";
  if (r.output.environmentWait && row.not_before && row.not_before > now()) {
    const wait = r.output.environmentWait as { message: string; retryAt?: string };
    return "等待环境恢复 · " + wait.message + (wait.retryAt ? ` ${localStamp(wait.retryAt, app.config.timezone)} 重试` : "");
  }
  // A coding round put back for a spent quota (code-stops.ts quotaPlan).
  if (r.kind === "code" && r.output.quotaWait && row.not_before && row.not_before > now()) return `等 AI 额度恢复，${localStamp(row.not_before, app.config.timezone)} 接着做`;
  if (r.kind === "wake" && r.input.onScript && row.not_before && row.not_before > now()) return `脚本${localStamp(row.not_before, app.config.timezone)} 再查一次，满足条件才唤醒`;
  if (row.not_before && row.not_before > now()) return `定时，${localStamp(row.not_before, app.config.timezone)} 开始`;
  if (row.lane) {
    const busy = await one<{ id: string }>(app.db, "select id from runs where lane = ? and status = 'running'", row.lane);
    const older = (await one<{ n: number }>(app.db, "select count(*) n from runs where lane = ? and status = 'queued' and created_at < ?", row.lane, row.created_at))!.n;
    if (busy || older) return `等同一会话里前面的运行${busy ? `（${busy.id} 进行中）` : ""}${older ? `，前面还有 ${older} 个` : ""}`;
  }
  const cls = classOf(row);
  if (relayOnly(app)) return "这台只转发设备请求，暂停本机运行";
  if (backupOnly(app) && cls !== "interactive" && !BACKUP_RUNS.has(row.kind)) return "这台只做备份：后台运行不开始，用途改回完整后接着跑";
  if (cls === "interactive") {
    const user = await personOf(app, row), mine = await runningFor(app, user), each = app.config.interactiveConcurrency;
    if (mine >= each) return `等${await userName(app, user)}自己的对话空位：每人同时最多 ${each} 个，正在运行 ${mine} 个`;
  }
  if (row.kind === "code" && !await isOwner(app, await personOf(app, row))) {
    const user = await personOf(app, row), each = app.config.agents.capacity.codePerMember;
    const mine = (await one<{ n: number }>(app.db, "select count(*) n from runs where status = 'running' and kind = 'code' and user_id = ?", user))!.n;
    if (mine >= each) return `等${await userName(app, user)}自己的编码空位：成员每人同时最多 ${each} 件，正在进行 ${mine} 件`;
  }
  if (writesPage(row.kind)) {
    const w = (await waitingPages(app)).get(row.id);
    if (w) return `等前面的页面写完：一个账号同时最多写 ${w.each} 页，正在写 ${w.writing} 页`;
  }
  const limit = limitOf(app, cls);
  const same = classSql(cls);
  const running = (await one<{ n: number }>(app.db, `select count(*) n from runs where status = 'running' and ${same}`))!.n;
  // In the background, the runs a person may have been waiting on go before the rest (nextRunnable).
  const personal = cls === "background" && PERSONAL.has(row.kind);
  const before = cls !== "background" ? "created_at < ?" : personal ? `kind in (${inList(PERSONAL)}) and created_at < ?` : `(kind in (${inList(PERSONAL)}) or created_at < ?)`;
  const ahead = (await one<{ n: number }>(app.db, `select count(*) n from runs where status = 'queued' and ${same} and ${before} and (not_before is null or not_before <= ?)`, row.created_at, now()))!.n;
  return `等${cls === "interactive" ? "对话总" : cls === "bulk" ? "存量整理" : cls === "check" ? "脚本检查" : "后台任务"}空位：同时最多 ${limit} 个${cls === "interactive" ? `（每人 ${app.config.interactiveConcurrency} 个）` : ""}，正在运行 ${running} 个${ahead ? `，前面还排着 ${ahead} 个` : ""}`;
}

// Count physical attempts, including a cancelled worker that is still releasing its slot.
const boardSlot = `(json_extract(q.input,'$.boardTaskId') is null or (
  (select count(*) from runs live where live.parent_id=q.parent_id and live.status='running'
    and json_extract(live.input,'$.boardTaskId') is not null) < ?
  and exists (select 1 from agent_work_tasks t where t.run_id=q.id and t.deadline_at>?)
))`;

async function claimRun(app: App, row: Row, person: string) {
  const input = JSON.parse(row.input);
  const at = now();
  if (!input.boardTaskId)
    return (await run(app.db, "update runs set status='running',started_at=?,beneficiary_id=?,identity_id=? where id=? and status='queued'", at, person, person, row.id)).changes === 1;
  const claimed = await tx(app.db, async () => {
    const changed = (await run(app.db, `update runs as q set status='running',started_at=?,beneficiary_id=?,identity_id=?
      where id=? and status='queued' and ${boardSlot}`, at, person, person, row.id, app.config.agents.workBoard.concurrency, at)).changes;
    if (!changed) return false;
    await run(app.db, `update agent_work_tasks set status='running',updated_at=?,
      attempts=json_set(attempts,'$[#-1].status','running','$[#-1].startedAt',?) where run_id=?`, at, at, row.id);
    return true;
  });
  if (claimed) await app.emit({ type: "work", workId: input.agentWorkId });
  return claimed;
}

async function nextRunnable(app: App): Promise<Row | undefined> {
  // A backup-only instance (base/node-mode.ts) runs what someone starts and the trials another device sent; its other background and bulk runs wait in the queue.
  if (relayOnly(app)) return;
  const backup = backupOnly(app);
  const open = ((backup ? ["interactive", "background"] : ["interactive", "background", "bulk", "check"]) as Cls[]).filter((c) => active[c] < limitOf(app, c));
  if (!open.length) return;
  const candidates = await all<Row>(
    app.db,
    `select * from runs q where q.status = 'queued' and json_extract(q.input,'$.boardDevice.mode') is not 'remote' and (q.not_before is null or q.not_before <= ?)
       and (q.kind != 'wake' or json_extract(q.input, '$.onRunEnd.runId') is null
         or json_extract(q.input, '$.onRunEnd.expiresAt') <= ?
         or exists (select 1 from runs target where target.id = json_extract(q.input, '$.onRunEnd.runId') and target.status in ('done','failed','cancelled')))
       and ${boardSlot}
       and (${open.map((c) => `(${classSql(c, "q.")}${backup && c === "background" ? ` and q.kind in (${inList(BACKUP_RUNS)})` : ""})`).join(" or ")})
       and (not ${answerSql("q.")} or q.user_id is null or q.user_id not in (select value from json_each(?)))
       and ${codeSlot}
       and (q.lane is null or not exists (select 1 from runs r where r.lane = q.lane and r.status = 'running'))
       and (q.lane is null or not exists (select 1 from runs r where r.lane = q.lane and r.status = 'queued'
         and (r.created_at < q.created_at or (r.created_at = q.created_at and r.rowid < q.rowid))))
     order by ${rankSql("q.")}, q.created_at limit 100`,
    now(), now(), app.config.agents.workBoard.concurrency, now(),
    JSON.stringify([...activeBy].filter(([, n]) => n >= app.config.interactiveConcurrency).map(([user]) => user)),
    app.config.agents.capacity.codePerMember,
  );
  const waiting = candidates.some(c => writesPage(c.kind)) ? await waitingPages(app) : undefined;
  const seenLanes = new Set<string>();
  for (const c of candidates) {
    if (waiting?.has(c.id)) continue;
    // Strict order inside a lane: only its oldest queued run may start.
    if (c.lane) {
      if (seenLanes.has(c.lane)) continue;
      seenLanes.add(c.lane);
      const older = await one<{ n: number }>(app.db, "select count(*) n from runs where lane = ? and status = 'queued' and created_at < ?", c.lane, c.created_at);
      if (older?.n) continue;
    }
    const cls = classOf(c);
    if (active[cls] >= limitOf(app, cls)) continue;
    if (cls === "interactive" && (activeBy.get(await personOf(app, c)) ?? 0) >= app.config.interactiveConcurrency) continue;
    return c;
  }
  return undefined;
}

/**
 * Fail interactive runs that have produced no event for a long time. Agent CLIs
 * can hang on prompts/network without ever settling; without this the lane stays
 * occupied, queued user messages never start, and every later message goes silent.
 */
async function watchStalls(app: App) {
  const cutoff = Date.now() - INTERACTIVE_STALL_MS;
  for (const [id, last] of heartbeats) {
    if (last > cutoff) continue;
    const row = await one<{ kind: string; status: string }>(app.db, "select kind, status from runs where id = ?", id);
    // It moved on while it was looked up.
    if (heartbeats.get(id) !== last) continue;
    if (!row || row.status !== "running") { heartbeats.delete(id); continue; }
    if (!INTERACTIVE.has(row.kind)) continue; // long background jobs are allowed
    const message = `长时间（${Math.round(INTERACTIVE_STALL_MS / 60000)} 分钟）没有任何进展，已自动中止；请重发消息，新的一轮会接管。`;
    const res = await run(app.db, "update runs set status='failed', error=?, finished_at=? where id=? and status='running'", message, now(), id);
    if (res.changes) {
      controllers.get(id)?.abort(new RunFailure(message));
      await addRunEvent(app, id, "error", { message });
      if (row.kind === "agent") await settleWorkRound(app, await getRun(app, id));
      console.warn(`[omem] 运行 ${id} 静默超时，已标记失败以释放会话通道`);
      await app.emit({ type: "run", runId: id, status: "failed" });
    }
    heartbeats.delete(id);
  }
}

export async function disabledModuleForRun(app: App, row: Pick<Row, "kind" | "input">) {
  return disabledRunModule(row, id => one<Pick<Row, "kind" | "input">>(app.db, "select kind, input from runs where id = ?", id));
}

async function cancelIfDisabled(app: App, row: Pick<Row, "id" | "kind" | "input">) {
  const off = await disabledModuleForRun(app, row);
  if (off) await finishQueued(app, await getRun(app, row.id), "cancelled", `模块 ${off} 已关闭`);
  return !!off;
}

async function kick(app: App) {
  if (!started || recovering) return;
  while (!stopping) {
    const next = await nextRunnable(app);
    if (!next || stopping) return;
    if (await cancelIfDisabled(app, next)) continue;
    const cls = classOf(next);
    const handler = handlers.get(next.kind);
    if (!handler) {
      await finishQueued(app, toRun(next), "failed", `没有处理器：${next.kind}`);
      continue;
    }
    // Atomic claim: several processes (server, CLI) may share one library.
    const person = await personOf(app, next);
    if (stopping) return;
    if (!await claimRun(app, next, person)) continue;
    // Counted at once: another round of this may be looking for room while the start is recorded.
    active[cls]++;
    if (cls === "interactive") activeBy.set(person, (activeBy.get(person) ?? 0) + 1);
    // A listener can cancel as soon as it learns that this run has started.
    const controller = new AbortController();
    controllers.set(next.id, controller);
    await app.emit({ type: "run", runId: next.id, status: "running" });
    // What it works on (the chat, conversation, messages and items its input names), for the runs beside it.
    await recordRunStart(app, next.id);
    if (cls === "interactive" || WAITED_KINDS.has(next.kind)) answering.add(next.id);
    heartbeats.set(next.id, Date.now());
    const r = toRun({ ...next, status: "running" });
    const ctx: RunContext = {
      app,
      run: r,
      signal: controller.signal,
      event: (type, data) => dbLater(async () => { heartbeats.set(r.id, Date.now()); await addRunEvent(app, r.id, type, data); }),
      output: (data) => setRunOutput(app, r.id, data),
    };
    // A run is nobody's message handling: it speaks as the bot its conversation belongs to (tools
    // and channels decide), not as whichever bot's event happened to queue it.
    await beginSearchLog(app, { ...r, userId: person });
    withDefaultChannels(() => searchRun.run(r.id, () => readingForRun(app, r.id, () => withOutputs(ctx, () => dbTurn(async () => {
      ctx.signal.throwIfAborted();
      return handler(ctx);
    })))))
      .finally(() => releaseAssignment(r.id))
      .then((out) => dbAfter(async () => {
        await flushRunText(app, r.id);
        if (controller.signal.reason instanceof RunFailure) throw controller.signal.reason;
        if (out) await setRunOutput(app, r.id, out);
        // Recall accounting: memories surfaced by recall and actually referenced by this run
        // (its answer, messages, tool writes) count as used.
        try {
          const recalled = (await all<{ memory_id: string }>(app.db, "select distinct memory_id from memory_recalls where run_id = ? and used = 0", r.id)).map((x) => x.memory_id);
          if (recalled.length) {
            void import("../../../context/memory/recall-stats.ts").then(({ usedMemoryIds, markUsed }) => dbAfter(async () => {
              await markUsed(app, r.id, await usedMemoryIds(app, r.id, recalled));
            }));
          }
        } catch {}
        const status = controller.signal.aborted ? "cancelled" : "done";
        // A quiet background inspection (nothing new, stay_quiet) stays out of the run list; so does a
        // conversation turn that a wake-up or a watched group's batch started and that had nothing to say.
        if (status === "done") await settleCarried(app, r.id);
        const quiet = status === "done" && out && (out as { quiet?: boolean }).quiet === true && (!INTERACTIVE.has(r.kind) || r.input.wake === true || !!r.input.mention || r.kind === "ask") ? 1 : 0;
        if (!(await run(app.db, "update runs set status=?, quiet=?, finished_at=? where id=? and status='running'", status, quiet, now(), r.id)).changes) return;
        if (status === "done" && await one(app.db, "select 1 from runs where id = ? and json_extract(output, '$.stayQuietState') = 'unresolved'", r.id)) {
          void import("../../../loops/chat/quiet-followup.ts").then(({ checkQuietFollowup }) => dbAfter(() => checkQuietFollowup(app, r.id)))
            .catch((e) => console.warn(`[omem] 检查未恢复问题的后续失败：${(e as Error).message}`));
        }
        if (r.kind === "code") await trySettleCodeChain(app, r.id);
        if (r.kind === "review" && typeof r.input.codeRunId === "string") await trySettleCodeChain(app, r.input.codeRunId);
        await settleWorkRound(app, r);
        settleWikiWrite(app, r);
        await app.emit({ type: "run", runId: r.id, status });
      }))
      .catch(async (error: Error) => dbAfter(async () => {
        // The data directory was closed under this run (shutdown, a test's teardown): there is nowhere
        // left to record how it ended, and the next start takes the run back from its row.
        if (!app.db.isOpen) return;
        await flushRunText(app, r.id);
        await graceForInterrupt(error, controller.signal);
        if (!app.db.isOpen) return;
        if (stopping && !controller.signal.aborted) return;
        if (error instanceof ResumeRunAt && !controller.signal.aborted) {
          // A dependency may have finished before this run became visible as queued.
          const { wait } = error;
          if (error instanceof ResumeAfterSendBudget) await setRunOutput(app, r.id, { sendBudgetUntil: error.at });
          await run(app.db, `update runs set status='queued',input=coalesce(?,input),not_before=case
            when ? and json_extract(input, '$.aiLoginWait.ready') = 1 then null else ? end where id=?`,
            wait ? JSON.stringify(wait.input) : null, Number(error instanceof ResumeAfterAiLogin), await wait?.ready() ? now() : error.at, r.id);
          if (wait || r.kind === "wake" || r.kind === "ingest" || error instanceof ResumeAfterSendBudget) await app.emit({ type: "run", runId: r.id, status: "queued" });
          return;
        }
        const failure = controller.signal.reason;
        if (controller.signal.aborted && failure instanceof RunFailure) error = failure;
        const cancelled = controller.signal.aborted ? !(failure instanceof RunFailure) : error.message === "CANCELLED";
        // The stall watchdog may already have recorded and announced the failure.
        if (!(await run(app.db, "update runs set status=?, error=?, finished_at=? where id=? and status='running'", cancelled ? "cancelled" : "failed", cancelled ? null : error.message, now(), r.id)).changes) return;
        // Only a terminal failure, after any allowed fallback. Keep the reason typed for schedulers.
        if (!cancelled && error instanceof SandboxStartError)
          error = await runSetupFault(app, "sandbox", error.message, { runId: r.id, role: "", kind: r.kind });
        if (!cancelled && error instanceof RunSetupError) await setRunOutput(app, r.id, { setupFault: error.fault });
        if (!cancelled && isAgentRunError(error)) await setRunOutput(app, r.id, { agentFailure: error.kind });
        if (!cancelled && error instanceof MemberLoginError) await setRunOutput(app, r.id, { memberLogin: error.login });
        if (r.kind === "code") await trySettleCodeChain(app, r.id);
        if (r.kind === "review" && typeof r.input.codeRunId === "string") await trySettleCodeChain(app, r.input.codeRunId);
        await settleWorkRound(app, r);
        settleWikiWrite(app, r);
        if (!cancelled) await addRunEvent(app, r.id, "error", { message: error.message });
        await app.emit({ type: "run", runId: r.id, status: cancelled ? "cancelled" : "failed" });
      }))
      .finally(() => dbAfter(async () => {
        await finishSearchLog(app, r.id);
        active[cls]--;
        if (cls === "interactive") {
          const left = (activeBy.get(person) ?? 1) - 1;
          if (left > 0) activeBy.set(person, left); else activeBy.delete(person);
        }
        releaseRun(r.id);
        controllers.delete(r.id);
        answering.delete(r.id);
        heartbeats.delete(r.id);
        forgetRunSequence(r.id);
        try { await finishCodeAssistantTurn(app, r); }
        catch (e) { console.warn(`[omem] 编码交办接手轮收尾失败：${(e as Error).message}`); }
        // A confirm card held back while the assistant was still at the work (code-confirm-hold.ts) goes out now, if it still waits.
        if (r.kind === "ask" || r.kind === "wake" || r.kind === "code" || r.kind === "review")
          void import("../../../loops/coding/code-confirm-hold.ts").then((m) => dbAfter(() => m.releaseHeldConfirms(app))).catch((e) => console.warn(`[omem] 确认卡没能发出：${(e as Error).message}`));
        // The data directory may have been closed while this run was finishing (shutdown, a test's teardown).
        try { await kick(app); }
        catch (e) { console.warn(`[omem] 排下一个运行失败：${(e as Error).message}`); }
        // Answers that came in while it worked go to its conversation; its suggested next steps are shown.
        import("../../asks/asks.ts")
          .then(({ settleAsks }) => dbAfter(() => settleAsks(app, r.id)))
          .catch((e) => console.warn(`[omem] 运行 ${r.id} 的提问收尾失败：${(e as Error).message}`));
      }));
  }
}

/** Multi-agent work: a finished or failed round hands over to the main assistant (agent-work.ts). */
async function settleWorkRound(app: App, r: Run) {
  if (r.kind !== "agent" || !(r.input as { agentWorkId?: string }).agentWorkId) return;
  if (r.input.boardTaskId) {
    await settleBoardRun(app, await getRun(app, r.id));
    return;
  }
  import("../../../context/work/agent-work.ts")
    .then(({ onWorkRunSettled }) => dbAfter(async () => onWorkRunSettled(app, await getRun(app, r.id))))
    .catch((e) => console.warn(`[omem] 多 Agent 工作推进失败：${(e as Error).message}`));
}

/** A Wiki page's writing ended: its generation retries what was not written, or reports (wiki/verify.ts). */
function settleWikiWrite(app: App, r: Run) {
  if (r.kind !== "wiki-write" && r.kind !== "wiki-resolve") return;
  // A page written for nominations of what to keep: they now point at it (wiki/distill.ts).
  if (Array.isArray(r.input.distill)) import("../../../context/wiki/distill.ts").then(({ settleWriteRun }) => dbAfter(async () => settleWriteRun(app, await getRun(app, r.id)))).catch((e) => console.warn(`[omem] 知识更新建议收尾失败：${(e as Error).message}`));
  import("../../../context/wiki/verify.ts")
    .then(({ settleWikiRun }) => dbAfter(async () => settleWikiRun(app, await getRun(app, r.id))))
    .catch((e) => console.warn(`[omem] Wiki 生成收尾失败：${(e as Error).message}`));
}

class RunFailure extends Error {}

export async function cancelRun(app: App, id: string) {
  await dbStart(() => stopRun(app, id));
  return getRun(app, id);
}

async function finishQueued(app: App, r: Run, status: "cancelled" | "failed", error: string | null) {
  const { id } = r;
  if (!(await run(app.db, "update runs set status=?,error=?,finished_at=? where id=? and status='queued'", status, error, now(), id)).changes) return;
  if (status === "failed") await addRunEvent(app, id, "error", { message: error });
  if (r.kind === "code") await trySettleCodeChain(app, id);
  if (r.kind === "review" && typeof r.input.codeRunId === "string") await trySettleCodeChain(app, r.input.codeRunId);
  if (r.input.boardTaskId) queueMicrotask(() => dbEvent(() => settleWorkRound(app, r)));
  settleWikiWrite(app, r);
  await app.emit({ type: "run", runId: id, status });
}

/** The queue transition is synchronous. Flow actions also await cancellation of the external job. */
export async function stopRun(app: App, id: string, failure?: string) {
  await cancelBrowserRun(app, id);
  const r = await getRun(app, id);
  if ((r.status === "running" || r.status === "queued") && (r.input.boardDevice as import("../../../context/work/work-device.ts").BoardDevice | undefined)?.mode === "remote") {
    await cancelBoard(app, String(r.input.agentWorkId), String(r.input.boardTaskId), id);
  } else if (r.status === "queued") {
    await finishQueued(app, r, failure ? "failed" : "cancelled", failure ?? null);
  } else controllers.get(id)?.abort(failure ? new RunFailure(failure) : undefined);
  if (r.kind === "flow-runner" && ["queued", "running"].includes(r.status))
    return import("../../../loops/flows/plugins/runner.ts").then(m => m.cancelRunnerJob(app,r))
      .catch(async e => { await addRunEvent(app,id,"error",{message:"取消外部作业失败：" + String(e)}); });
}

/** A running run asked to stop (cancelRun) that has not ended yet. */
export function stopRequested(id: string) {
  return !!controllers.get(id)?.signal.aborted;
}

/**
 * Work that runs inside another run's handler but has a run of its own (a second look,
 * code-overlap.ts): cancelling that run aborts `controller`. Returns the undo.
 */
export function trackAbort(id: string, controller: AbortController) {
  controllers.set(id, controller);
  return () => {
    if (controllers.get(id) === controller) controllers.delete(id);
  };
}

/** Resolve when a run reaches a terminal state (used by CLI and tests). */
export async function waitForRun(app: App, id: string): Promise<Run> {
  let changed = false, wake: (() => void) | undefined;
  const listener = (e: { type: string; runId?: string }) => {
    if (e.type !== "run" || e.runId !== id) return;
    changed = true;
    wake?.();
  };
  app.events.on("event", listener);
  try {
    for (;;) {
      changed = false;
      const r = await getRun(app, id);
      if (["done", "failed", "cancelled"].includes(r.status)) return r;
      // Another process sharing the library may be the one running it.
      if (!changed) await new Promise<void>((go) => {
        const timer = setTimeout(go, 1500);
        wake = () => { clearTimeout(timer); go(); };
      });
    }
  } finally { app.events.off("event", listener); }
}

/** The only running turn that may take a front transfer. Otherwise it gets its own ask. */
export async function passedWorkingRun(app: App, input: Record<string, unknown>) {
  const id = (input.passedOn as { frontRunId?: string } | undefined)?.frontRunId;
  const target = (input.passedOn as { targetRunId?: string } | undefined)?.targetRunId;
  if (id && target) return await one(app.db, `select 1 from runs f join json_each(f.input,'$.workingRunIds') w on w.value=? where f.id=? and f.kind='front'`, target, id) ? target : undefined;
  return id && (await one<{ target: string | null }>(app.db, "select json_extract(input,'$.workingRunId') target from runs where id=? and kind='front'", id))?.target;
}

/** Follow the run responsible for the answer, without changing the original run's event stream. */
export async function waitForAnswerRun(app: App, id: string, onNext?: (id: string) => void | Promise<void>) {
  let done = await waitForRun(app, id);
  for (let hops = 0; hops < 5; hops++) {
    const next = done.kind === "front" && done.status === "done" ? (done.output.movedTo ? null : done.output.handedTo) : done.status !== "done" ? done.output.replacedBy : null;
    if (typeof next !== "string") break;
    await onNext?.(next);
    done = await waitForRun(app, next);
  }
  return done;
}

/** Test-only: override the handler for a run kind (real ACP agents are not needed in unit tests). */
export const __testHandlers = handlers;
