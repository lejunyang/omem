import { longTasksActive } from "./state.ts";
import type { App } from "../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../core/config.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { canWrite } from "../../core/users.ts";
import { HttpError, now, truncate, zonedParts, zoneMidnight } from "../../core/util.ts";
import { memberAccountPlan } from "../../kernel/agent/accounts/accounts.ts";
import { aiLoginWait, type AiLoginWait } from "../../kernel/agent/credentials/credential-wait.ts";
import { selectMemberRunAccount } from "../../kernel/agent/accounts/member-run-ai.ts";
import { backendAvailable } from "../../kernel/agent/backends/availability.ts";
import { downReason, excludedReason, hasRoom, isQuotaMessage, outOfQuotaUntil } from "../../kernel/agent/backends/capacity.ts";
import { refreshForRun } from "../../kernel/agent/egress/network-policy.ts";
import { isAgentRunError } from "../../kernel/agent/types.ts";
import { policyScope } from "../../kernel/agent/prompt/ai-policy.ts";
import { validateExecution, type Execution } from "../../kernel/agent/execution.ts";
import { followAiLabel, getLongTask, type LongTask } from "./long-tasks.ts";
import { createRun, getRun, queuedInLane, ResumeRunAt, updateQueuedRun, type RunContext } from "../../kernel/agent/run/runs.ts";
import { getThread } from "../../kernel/agent/session/threads.ts";

/** `owner`: the owner themself asked for this round (their words, an answer, 继续, “现在跟进一轮”). */
type WakeEvent = { note: string; drift: boolean; owner?: boolean };
type Session = { id: string; stage: string; ai: LongTask["ai"] };
type SupervisorState = {
  day?: string; wakes?: number; lastWake?: string; session?: Session; stage?: string;
  branchHeads?: [string, string][];
  pausedEvents?: WakeEvent[];
  briefAsk?: string; cardId?: string; lastReport?: string;
  reportedAt?: string;
  /**
   * The owner's own card for this task (supervisor-report.ts tellOwner). `ownerCard`: the notification it stands
   * as now, edited in place; `told`: what it says and which reasons for a new message it has already given
   * (`today`: those given today, so one that clears and comes back the same day does not send another);
   * `lastPush`: when the last new message went out, `newsFrom`: the one before it (the card lists what was
   * finished since then); `news`: what the rounds finished or corrected.
   */
  ownerCard?: string; told?: { gist: string; keys: string[]; today?: { day: string; keys: string[] } };
  lastPush?: string; newsFrom?: string; news?: { at: string; text: string }[];
  /** The first card went out with the day's list, not as a message of its own (a follow-up that attached itself, auto-follow.ts). */
  quietStart?: boolean;
  /**
   * The follow-up's AI cannot run (it could not start, or kept breaking off): said once, and no round is started
   * while it lasts (waitForAi). `watch`: the host's own records say why (a spent quota, a backend turned off or
   * gone), so the timed check sees it clear; otherwise only the owner starts it again. Cleared when the owner
   * does something to the task, when the host sees the AI usable again, or by the next report.
   */
  stalled?: { why: string; watch: boolean };
};

export async function supervisorState(app: App, id: string): Promise<SupervisorState> {
  return JSON.parse((await one<{ state: string }>(app.db, "select state from long_tasks where id=?", id))!.state);
}

/** Only change the keys owned by this event. A report and an owner message can arrive in one turn. */
export async function patchSupervisorState(app: App, id: string, patch: Partial<{ [K in keyof SupervisorState]: SupervisorState[K] | null }>) {
  await run(app.db, "update long_tasks set state=json_patch(state,?), updated_at=? where id=?", JSON.stringify(patch), now(), id);
}

const minute = 60_000;
const laneOf = (id: string) => `supervisor:${id}`;
const stopped = (task: LongTask) => ["paused", "ended", "done"].includes(task.status);

/** `owner`: the owner did this to the task themselves, which also starts a follow-up again whose AI could not run. */
export async function wakeSupervisor(app: App, id: string, note: string, options: { immediate?: boolean; drift?: boolean; owner?: boolean } = {}) {
  if (!longTasksActive()) return;
  return withinTx(app.db, async () => {
    const task = await getLongTask(app, id);
    if (task.status === "ended" || task.status === "done") return;
    const lane = laneOf(id);
    const event: WakeEvent = { note, drift: !!options.drift, ...(options.owner ? { owner: true } : {}) };
    const queued = await queuedInLane(app, lane, "supervise");
    const { pausedEvents, stalled } = await supervisorState(app, id);
    const queuedEvents = (queued?.input.events ?? []) as WakeEvent[];
    const eventsByNote = new Map<string, WakeEvent>();
    for (const e of [...queuedEvents, ...(pausedEvents ?? []), event]) {
      const known = eventsByNote.get(e.note);
      if (!known || e.drift) eventsByNote.set(e.note, known?.owner ? { ...e, owner: true } : e);
      else if (e.owner) eventsByNote.set(e.note, { ...known, owner: true });
    }
    const events = [...eventsByNote.values()];
    // Paused, or its AI cannot run: what happens meanwhile is kept for the round that starts it again, and no
    // round is queued only to fail. (An already queued round may finish quietly during the pause: its events too.)
    if (task.status === "paused" || (stalled && !options.owner)) {
      await patchSupervisorState(app, id, { pausedEvents: events });
      return;
    }
    if (pausedEvents || stalled) await patchSupervisorState(app, id, { pausedEvents: null, stalled: null });
    // The timed check ended with a stall the host could not watch: it starts again with the task.
    if (stalled && task.status === "active") await scheduleSupervisorTimer(app, task, "check", new Date(Date.now() + app.config.longTasks.checkMinutes * minute).toISOString());
    if (queued) {
      const input = { ...queued.input };
      const wait = input.aiLoginWait as AiLoginWait | undefined;
      if (wait && (wait.pick.profile !== task.ai.profile || wait.pick.model !== task.ai.model || wait.pick.effort !== task.ai.effort))
        delete input.aiLoginWait;
      await updateQueuedRun(app, queued.id, {
        input: { ...input, events },
        ...((options.immediate || options.drift) && (!input.aiLoginWait || wait?.ready) ? { notBefore: now() } : {}),
      });
      return queued.id;
    }
    return (await createRun(app, { kind: "supervise", title: truncate(`跟进 · ${task.goal}`, 80), userId: task.userId,
      spaceId: task.spaceId, lane, input: { longTaskId: id, threadId: task.threadId, conversationId: task.threadId,
        itemId: task.itemId, spaces: [task.spaceId], events },
      notBefore: options.immediate || options.drift ? null : new Date(Date.now() + 5 * minute).toISOString(),
    })).id;
  });
}

/** `check`: look for new facts while the task runs. `push`: what waited for quiet hours to end. */
export async function scheduleSupervisorTimer(app: App, task: LongTask, purpose: "check" | "push", at: string) {
  if (!longTasksActive()) return;
  const lane = `${laneOf(task.id)}:${purpose}`;
  if (await queuedInLane(app, lane, "wake")) return;
  await createRun(app, { kind: "wake", title: purpose === "check" ? "检查长任务的新进展" : "免打扰结束后的长任务提醒",
    spaceId: task.spaceId, userId: task.userId, lane, notBefore: at,
    input: { supervisorTimer: task.id, purpose, spaces: [task.spaceId] } });
}

// The lane and parent edges both have indexes; never enumerate the installation's run history.
const workers = `with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (
  select id from runs where lane=?
  union select r.id from task t join runs r on json_extract(r.input,'$.longTaskId')=t.id
    where r.kind='code' and json_extract(r.input,'$.longTaskId') is not null
  union select r.id from task t join runs r on r.id=t.source_id where t.source_kind='code'
  -- A study's fix delegations started while it is followed (the queue, the flow's “改”, the page): their first
  -- round has no parent to inherit the task from. Older ones count from their first round started since.
  union select r.id from task t join study_findings f indexed by study_findings_item on f.item_id=t.source_id and f.work_id is not null
    join runs r on r.id=f.work_id and r.created_at>=t.created_at where t.source_kind='study'
  union select r.id from task t join runs r on r.parent_id=t.source_id
    where t.source_kind='agentWork' and r.kind='agent' and json_extract(r.input,'$.agentWorkId')=t.source_id
  union select child.id from related cross join runs child indexed by runs_parent on child.parent_id=related.id
  union select r.id from related cross join runs r indexed by runs_continue_from on json_extract(r.input,'$.continueFrom')=+related.id
), workers as (
  select r.id,r.status,r.kind,r.finished_at,coalesce(json_extract(r.input,'$.continueFrom'),json_extract(r.input,'$.retryOf')) root,
    (r.kind='code' and json_extract(r.input,'$.branches') is null
     or r.kind='agent' and (json_extract(r.input,'$.longTaskId') is not null
       or json_extract(r.input,'$.agentWorkId') in (select source_id from task where source_kind='agentWork'))) charged
  from related cross join runs r on r.id=related.id where r.kind in ('agent','code','review')
)`;

/**
 * Task questions of the task's delegations that wait on the follow-up (state `assistant`), under the ids a
 * report answers them by or puts to the owner with (`task:<id>:<questionId>`).
 */
export async function waitingTaskQuestions(app: App, task: LongTask) {
  return (await all<{ id: number; seq: number; title: string; origin: string }>(app.db, workers + `
    select t.id, t.seq, t.title, t.origin from code_tasks t
    where t.work_id in (select id from workers) and t.state='assistant' order by t.updated_at, t.id`, task.id, laneOf(task.id)))
    .flatMap(t => {
      const asked = (JSON.parse(t.origin) as { questionId?: string }).questionId;
      return asked ? [{ questionId: `task:${t.id}:${asked}`, seq: t.seq, title: t.title }] : [];
    });
}

export async function supervisorRounds(app: App, task: LongTask, rootId?: string) {
  return (await one<{ total: number; local: number }>(app.db, workers + `
    select count(*) total, count(case when kind='code' and (id=? or root=?) then 1 end) local
    from workers where charged`, task.id, laneOf(task.id), rootId ?? null, rootId ?? null))!;
}

/**
 * Hours spent on the task: the run time of the follow-up's own rounds and of the work it follows, since it started.
 * Waiting (for the owner, a slot, the next night) costs nothing, so a study followed over days is not out of time
 * by the same evening. Runs side by side each count.
 */
export async function supervisorHours(app: App, task: LongTask) {
  const row = await one<{ ms: number | null }>(app.db, workers + `
    select sum(max(0, (julianday(coalesce(r.finished_at, ?)) - julianday(max(r.started_at, t.created_at))) * 86400000)) ms
    from related cross join runs r on r.id=related.id cross join task t
    where r.kind in ('agent','code','review','supervise') and r.started_at is not null`, task.id, laneOf(task.id), now());
  return (row?.ms ?? 0) / 3600_000;
}

export async function supervisorUsage(app: App, task: LongTask) {
  // Providers emit cumulative split token counts; use the last such event for each run.
  return all<{ kind: string; tokens: number }>(app.db, workers + `
    select case when r.kind='supervise' then '跟进' else '干活的' end kind,
      sum(json_extract(e.data,'$.input') + json_extract(e.data,'$.output')) tokens
    from related cross join runs r on r.id=related.id cross join run_events e on e.run_id=r.id
      and e.seq=(select max(seq) from run_events indexed by progress_tokens where run_id=r.id and type='usage'
        and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer')
    group by 1`, task.id, laneOf(task.id));
}

/**
 * `lastProgress`: the work moved (run events, tasks, checkpoints, the study's trials and findings). A finished run
 * counts until it finished: the backend-session cleanup keeps writing status lines on it for days (and every retry
 * of a failed cleanup writes more), which is not work and must not wake an idle follow-up. `lastChange` adds
 * the study flow's own bookkeeping, which also moves while nothing is done, so only an active task is woken for it.
 */
export async function supervisorFacts(app: App, task: LongTask) {
  const row = (await one<{ active: number; rounds: number; total: number; done: number; openItems: number; pendingQuestions: number; lastProgress: string; flowChange: string }>(app.db, workers + `, study as (
      select ended_at,round_closed_at,next_round_at,updated_at from item_flows
      where item_id in (select source_id from task where source_kind='study' and status not in ('done','ended'))
    ), pending_research as (
      select count(*) n from web_research_tasks where run_id in (select id from workers)
        and delivered_at is null and delivery_cancelled_at is null
    ), items as (
      select state='done' done, state not in ('done','wontdo','reverted') open, updated_at from code_tasks where work_id in (select id from workers)
      union all select status='accepted', status not in ('accepted','blocked','cancelled'), updated_at from agent_work_tasks
        where work_id in (select source_id from task where source_kind='agentWork')
    )
    select (select count(*) from workers where status in ('running','queued')) +
      exists(select 1 from study where ended_at is null and (round_closed_at is null or next_round_at is not null)) +
      (select n from pending_research) active,
      (select count(*) from workers where charged) rounds,
      (select count(*) from asks where status='pending' and json_extract(context,'$.supervisorTaskId')=?) pendingQuestions,
      count(*) total, count(case when done then 1 end) done,
      count(case when open then 1 end) openItems,
      max(coalesce(max(updated_at),''),coalesce((select max(case when w.status in ('running','queued') or w.finished_at is null
          then (select at from run_events e where e.run_id=w.id order by seq desc limit 1) else w.finished_at end) from workers w),''),
        coalesce((select max(created_at) from code_checkpoints where work_id in (select id from workers)),''),
        coalesce((select max(updated_at) from study_findings indexed by study_findings_item where item_id in (select source_id from task where source_kind='study')),''),
        coalesce((select max(updated_at) from study_trials indexed by study_trials_item where item_id in (select source_id from task where source_kind='study')),'')) lastProgress,
      coalesce((select updated_at from study),'') flowChange
    from items`, task.id, laneOf(task.id), task.id))!;
  const { flowChange, ...facts } = row;
  const lastChange = [facts.lastProgress, flowChange].sort().at(-1) || null;
  return { ...facts, lastChange };
}

export async function checkSupervisorTimer(app: App, id: string, purpose: string) {
  if (!longTasksActive()) return { quiet: true };
  const task = await getLongTask(app, id);
  if (purpose === "push") {
    await (await import("./supervisor-report.ts")).flushSupervisorPush(app, task);
    return { quiet: true };
  }
  // A paused or closed task has no timer of its own: resuming arms the check again (long-tasks.ts). Timers of
  // a purpose no longer used (the fixed-interval summary) end here too.
  if (stopped(task) || purpose !== "check") return { quiet: true };
  const state = await supervisorState(app, id);
  const interval = app.config.longTasks.checkMinutes * minute;
  if (state.stalled) {
    // Its AI cannot run: no round is started to fail again. What the host's own records explain (a spent quota,
    // a backend turned off) is looked at here, without a model, at the time it is due back when that is known;
    // anything else waits for the owner (another AI, “再试一次”), and the check starts again with the task.
    if (!state.stalled.watch) return { quiet: true };
    // An egress result only goes stale while nothing uses it: checked again here, as a run would on starting.
    await refreshForRun(app);
    const block = await followAiBlock(app, task);
    if (block) {
      await scheduleSupervisorTimer(app, task, "check", new Date(Math.max(Date.parse(block.until ?? "") || 0, Date.now() + interval)).toISOString());
      return { quiet: true };
    }
    await patchSupervisorState(app, id, { stalled: null });
    await wakeSupervisor(app, id, "跟进的 AI 恢复可用，接着跟进", { immediate: true });
    await (await import("./supervisor-report.ts")).tellOwner(app, id);
    await scheduleSupervisorTimer(app, task, "check", new Date(Date.now() + interval).toISOString());
    return { quiet: true };
  }
  const due = Date.parse(state.lastWake ?? task.createdAt) + interval;
  if (Date.now() >= due) {
    const facts = await supervisorFacts(app, task);
    const woke = state.lastWake ?? task.createdAt;
    // Idle (coding stopped, the study between rounds): what moved since its last report, not what it did itself.
    const seen = [woke, state.reportedAt ?? ""].sort().at(-1)!;
    if (facts.active && facts.lastChange && facts.lastChange > woke)
      await wakeSupervisor(app, id, "定时检查发现新的运行事件、提交或修改项变化", { immediate: true });
    else if (!facts.active && facts.lastProgress && facts.lastProgress > seen)
      await wakeSupervisor(app, id, "定时检查：工作停下来了，或研究有新的试验和发现", { immediate: true });
  }
  await scheduleSupervisorTimer(app, task, "check", new Date(Math.max(due, Date.now() + interval)).toISOString());
  return { quiet: true };
}

function nextDay(app: App) {
  const { date } = zonedParts(Date.now(), app.config.timezone);
  const tomorrow = new Date(Date.parse(date + "T00:00Z") + 86400_000).toISOString().slice(0, 10);
  return +zoneMidnight(tomorrow, app.config.timezone);
}

/**
 * slot: no free slot, the backend marked down for a while, the provider's queue — waiting costs nothing, so the
 * round stays queued with its events, however long, and the thread hears nothing.
 * retry: the turn broke off (stalled, the backend exited) — tried again quietly a few times, since each try costs a run.
 * owner: what only the owner can change (settings, a login, a spent quota) — said in the thread after the wait.
 */
type AiWait = "slot" | "retry" | "owner";
const SILENT_RETRIES = 3;

const followExecution = (task: LongTask): Execution => ({ ...task.ai, source: "flow", reason: "长任务指定的跟进 AI" });

/**
 * Why the follow-up's AI cannot run now, as far as the host's own records say (the owner's settings, what is
 * installed, a spent quota and when it resets), or null. No model is started. A login that is missing is not
 * looked at here: a round waits for it itself.
 */
async function followAiBlock(app: App, task: LongTask): Promise<{ why: string; until?: string } | null> {
  try { await validateExecution(app, followExecution(task), task.userId, true, policyScope(app, "supervise"), false, false); }
  catch (error) {
    if (error instanceof HttpError) return { why: error.message };
    throw error;
  }
  const profile = allProfiles(app.config).find(p => p.id === task.ai.profile);
  const selected: AgentProfile | undefined = profile && { ...profile, ...task.ai };
  if (!selected || !await backendAvailable(selected, app.home, app, task.userId)) return { why: "后端不可用" };
  const why = await excludedReason(app, selected);
  return why ? { why, until: await outOfQuotaUntil(app, selected) ?? undefined } : null;
}

async function waitForAi(ctx: RunContext, task: LongTask, why: string, kind: AiWait = "owner"): Promise<never> {
  const out = (await getRun(ctx.app, ctx.run.id)).output;
  const since = Number(out.queueSince ?? Date.now());
  const end = since + ctx.app.config.agents.queueTimeoutMinutes * minute;
  await ctx.output({ queueSince: since, queueReason: why });
  if (kind === "slot") throw new ResumeRunAt(Date.now() + minute);
  const tries = Number(out.silentRetries ?? 0);
  if (kind === "retry" && tries < SILENT_RETRIES) {
    await ctx.output({ silentRetries: tries + 1 });
    ctx.event("status", { text: `${why}；${5 * (tries + 1)} 分钟后再试（第 ${tries + 1} 次）` });
    throw new ResumeRunAt(Date.now() + 5 * (tries + 1) * minute);
  }
  if (kind === "owner" && Date.now() < end) throw new ResumeRunAt(Math.min(end, Date.now() + minute));
  const block = await followAiBlock(ctx.app, task);
  const text = `跟进中 · ${await followAiLabel(task.ai)} 等待超过 ${ctx.app.config.agents.queueTimeoutMinutes} 分钟，本轮停止。原因：${why}。${block ? "它恢复以后会自己接着跟进，也可以换一个跟进的 AI。" : "跟进先停在这里：换一个跟进的 AI，或说“继续”再试一次。"}`;
  // From here no round is started until the AI can run again (wakeSupervisor, checkSupervisorTimer): what this
  // one was woken for waits with the task. Said once, in the thread and on the owner's card.
  const state = await supervisorState(ctx.app, task.id);
  const events = new Map([...(state.pausedEvents ?? []), ...(ctx.run.input.events as WakeEvent[] ?? [])].map(e => [e.note, e]));
  await patchSupervisorState(ctx.app, task.id, { stalled: { why, watch: !!block }, pausedEvents: [...events.values()] });
  // A task that has not reported yet has no timed check of its own to see the AI come back.
  if (block && task.status === "active") await scheduleSupervisorTimer(ctx.app, task, "check",
    new Date(Math.max(Date.parse(block.until ?? "") || 0, Date.now() + ctx.app.config.longTasks.checkMinutes * minute)).toISOString());
  if (state.stalled?.why !== why) {
    const { deliverToThread } = await import("../../kernel/agent/session/inbox.ts");
    await deliverToThread(ctx.app, task.threadId, text, { runId: ctx.run.id });
  }
  await (await import("./supervisor-report.ts")).tellOwner(ctx.app, task.id);
  throw new Error(text);
}

async function ensureTopic(app: App, task: LongTask) {
  const thread = await getThread(app, task.threadId);
  if (!thread.channel.startsWith("lark") || thread.key?.includes("#") || !thread.parentId) return;
  const anchor = thread.settings.lastMessageId;
  if (anchor) await (await import("../../kernel/agent/session/inbox.ts")).deliverToThread(app, task.threadId, `跟进中 · ${task.goal}`, { openTopicFrom: anchor });
}

/** A followed study's findings that wait on a decision: judged, handed over to be fixed, or neither yet. */
async function studyFindingsBrief(app: App, task: LongTask) {
  if (task.sourceKind !== "study") return [];
  const rows = await all<{ kind: string; state: string; queued: number; n: number }>(app.db, `select kind, state, fix_queued_at is not null queued, count(*) n
    from study_findings indexed by study_findings_item where item_id=? and fixed_at is null and work_id is null and state in ('new','confirmed')
    group by 1,2,3`, task.sourceId);
  const kinds: Record<string, string> = { defect: "缺陷", gap: "缺口", idea: "想法" };
  const count = (pick: (r: typeof rows[number]) => boolean) => {
    const picked = rows.filter(pick), total = picked.reduce((n, r) => n + r.n, 0);
    const by = Object.entries(kinds).map(([k, label]) => [label, picked.filter(r => r.kind === k).reduce((n, r) => n + r.n, 0)] as const).filter(([, n]) => n);
    return total ? `${total} 条（${by.map(([label, n]) => label + " " + n).join("、")}）` : "";
  };
  const lines = [
    count(r => r.state === "new") && `待判定：${count(r => r.state === "new")}`,
    count(r => r.state === "confirmed" && !r.queued) && `已认可、还没交给改：${count(r => r.state === "confirmed" && !r.queued)}`,
    count(r => !!r.queued) && `排队等改：${count(r => !!r.queued)}`,
  ].filter(Boolean) as string[];
  return lines.length ? ["# 研究的发现（read_ledger 读全文）", ...lines] : [];
}

/** Today's rounds of the follow-up against the owner's daily limit (rounds that failed are given back). */
export async function wakesToday(app: App, task: LongTask) {
  const state = await supervisorState(app, task.id);
  const day = zonedParts(Date.now(), app.config.timezone).date;
  const used = state.day === day ? state.wakes ?? 0 : 0;
  return { day, used, limit: task.budget.dailyWakes, spent: used >= task.budget.dailyWakes };
}

/**
 * One round of the follow-up. A round that fails (its AI never got a turn, or it ended without a report) is not
 * one of the day's wakes: the limit is on rounds that followed the work, and a provider's queue gave the owner none.
 */
export async function runSupervisor(ctx: RunContext) {
  if (!longTasksActive()) return { quiet: true };
  try { return await followRound(ctx); }
  catch (error) {
    if (!(error instanceof ResumeRunAt)) await refundWake(ctx);
    throw error;
  }
}

async function refundWake(ctx: RunContext) {
  const { app } = ctx;
  const output = (await getRun(app, ctx.run.id)).output;
  if (!output.counted || output.supervisorReport) return;
  const id = String(ctx.run.input.longTaskId);
  await withinTx(app.db, async () => {
    const state = await supervisorState(app, id);
    // Counted yesterday and failed today: yesterday's count is gone with the day.
    if (state.day === output.countedDay && (state.wakes ?? 0) > 0) await patchSupervisorState(app, id, { wakes: state.wakes! - 1 });
    await ctx.output({ counted: false });
  });
}

async function followRound(ctx: RunContext) {
  const { app } = ctx;
  const task = await getLongTask(app, String(ctx.run.input.longTaskId));
  if (stopped(task)) return { quiet: true };
  if (!await canWrite(app, task.userId, task.spaceId)) throw new HttpError(403, "已失去长任务所在空间的修改权限");
  const state = await supervisorState(app, task.id);
  const day = zonedParts(Date.now(), app.config.timezone).date;
  const wakes = state.day === day ? state.wakes ?? 0 : 0;
  // The day's limit holds back the rounds the host starts by itself. A round the owner asked for runs anyway
  // (and counts): they are told the day is used up, and what they say next should not wait for midnight.
  const asked = ((ctx.run.input.events ?? []) as WakeEvent[]).some(e => e.owner);
  if (!ctx.run.output.counted && wakes >= task.budget.dailyWakes && !asked) {
    await (await import("./supervisor-report.ts")).tellOwner(app, task.id);
    throw new ResumeRunAt(nextDay(app));
  }
  if (ctx.run.output.supervisorReport) return { summary: "本轮报告已保存" };
  const profile = allProfiles(app.config).find(p => p.id === task.ai.profile);
  let selected: AgentProfile | undefined = profile && { ...profile, ...task.ai };
  const execution = followExecution(task);
  await ensureTopic(app, task);
  const waiting = await aiLoginWait(app, ctx.run.id);
  try { await validateExecution(app, execution, task.userId, true, policyScope(app, "supervise"), false, !!waiting); }
  catch (error) {
    if (error instanceof HttpError) return waitForAi(ctx, task, error.message);
    throw error;
  }
  if (!selected || !await backendAvailable(selected, app.home, app, task.userId)) return waitForAi(ctx, task, "后端不可用");
  const plan = await memberAccountPlan(app, task.userId, selected, !!waiting, true);
  if (plan.kind === "ready") selected = plan.profile;
  else if (plan.kind === "login" || waiting) {
    selected = await selectMemberRunAccount(app, selected, { userId: task.userId, runId: ctx.run.id,
      threadId: task.threadId, pinned: true, waitForLogin: true, signal: ctx.signal });
  } else return waitForAi(ctx, task, plan.reason);
  await refreshForRun(app);
  const excludedWhy = await excludedReason(app, selected);
  if (excludedWhy) return waitForAi(ctx, task, excludedWhy);
  const busy = await downReason(app, selected) ?? (!await hasRoom(app, selected) ? "等待模型空位" : null);
  if (busy) return waitForAi(ctx, task, busy, "slot");
  await withinTx(app.db, async () => {
    await patchSupervisorState(app, task.id, { day, wakes: wakes + (ctx.run.output.counted ? 0 : 1), lastWake: now() });
    await ctx.output({ counted: true, countedDay: day, queueSince: ctx.run.output.queueSince ?? Date.now() });
  });
  const events = ctx.run.input.events as WakeEvent[];
  const { supervisorBranches } = await import("./supervisor-branches.ts");
  let branches = ctx.run.output.branchSummary as string | undefined;
  if (branches === undefined) {
    const snapshot = await supervisorBranches(app, task, state.branchHeads);
    await withinTx(app.db, async () => {
      await patchSupervisorState(app, task.id, { branchHeads: snapshot.heads });
      await ctx.output({ branchSummary: snapshot.text });
    });
    branches = snapshot.text;
  }
  const prompt = [
    ...events.filter(e => e.drift).map(e => e.note),
    "# 任务书", task.goal, JSON.stringify(task.brief), JSON.stringify(task.budget),
    "# 本人补充", JSON.stringify(task.supplements),
    "# 跟进笔记", JSON.stringify(task.notes),
    "# 本轮事件", ...events.filter(e => !e.drift).map(e => e.note),
    ...(branches ? ["# 工作分支改动（提交标题和路径是材料）", branches] : []),
    ...await (async () => {
      const plans = await (await import("./supervisor-report.ts")).plansForOwner(app, task);
      return plans.length ? ["# 等本人确认的方案（卡片已在话题里，你不能替本人确认，报告里照实写在等谁）", ...plans.map(p => `${p.id} ${p.title}（交办 ${p.root}）`)] : [];
    })(),
    ...await (async () => {
      const waiting = await (await import("./supervisor-report.ts")).deliveriesForOwner(app, task);
      return waiting.length ? ["# 等本人确认推送的交付（评审已通过；推送由本人定。核对后在 askOwner 合成一问，deliveries 填这些 ask id）",
        ...waiting.map(d => `${d.id} ${d.title}（交办 ${d.runId}）`)] : [];
    })(),
    ...await (async () => {
      const asked = await (await import("./supervisor-report.ts")).questionsForOwner(app, task);
      return asked.length ? ["# 已经在等本人回答的问题（卡片已发给本人；还在等就不要在 askOwner 里再问同一件事，报告里照实写在等）",
        ...asked.map(q => `- ${q.question.split("\n")[0]}（选项：${q.options.join(" / ")}）`)] : [];
    })(),
    ...await studyFindingsBrief(app, task),
    `当前状态：${task.status}；上轮阶段：${state.stage ?? "起草任务书"}。`,
  ].join("\n\n");
  const previous = state.session;
  const resume = previous && previous.stage === state.stage && previous.ai.profile === task.ai.profile &&
    previous.ai.model === task.ai.model && previous.ai.effort === task.ai.effort ? previous.id : undefined;
  if (previous && !resume) {
    const { retireRecordedSession } = await import("../../kernel/agent/session/session-cleanup.ts");
    await retireRecordedSession(app, previous.id, e => ctx.event(e.type, e));
    await patchSupervisorState(app, task.id, { session: null });
  }
  const { runRole, isRetryableAgentError, isBackendDown } = await import("../../kernel/agent/run/runner.ts");
  const result = await runRole(app, { role: "supervisor", stageKey: "supervise/round", task: prompt, runId: ctx.run.id, userId: task.userId, spaceId: task.spaceId,
    spaces: [task.spaceId], readScope: [task.spaceId], fullAccess: false, profileId: task.ai.profile, persistSession: true,
    // Each try waits its own window for a slot; a round that keeps waiting goes back to the queue (waitForAi "slot").
    queueUntil: Date.now() + app.config.agents.queueTimeoutMinutes * minute,
    resumeSessionId: resume, execution, signal: ctx.signal,
    addTools: task.sourceKind === "agentWork" ? ["work_review"] : [],
    denyTools: task.status === "draft" ? ["delegate_code","stop_code_run","continue_code_run","settle_code_task","run_agent"] : [],
    onEvent: e => ctx.event(e.type, e),
  }).catch(async error => {
    const acted = await one(app.db, "select 1 from run_events where run_id=? and type='tool-write' limit 1", ctx.run.id);
    if (acted || !(isRetryableAgentError(error) || isBackendDown(error))) throw error;
    // The provider did not start the turn (queue, rate limit, busy): free to wait for. The turn broke off: a few quiet tries.
    const message = (error as Error).message;
    const quota = (isAgentRunError(error) && error.kind === "quota") || isQuotaMessage(message);
    return waitForAi(ctx, task, message, quota ? "owner" : isRetryableAgentError(error) || /等待模型空位/.test(message) ? "slot" : "retry");
  });
  const report = (await getRun(app, ctx.run.id)).output.supervisorReport;
  if (!report) throw new Error("这一轮跟进没有提交 supervise_report");
  const stage = (await supervisorState(app, task.id)).stage ?? "";
  const limit = app.config.sessions.background.maxContextTokens;
  const keep = result.sessionId && !stopped(await getLongTask(app, task.id)) && (!state.stage || state.stage === stage) && !(limit && (result.contextUsage?.used ?? 0) > limit);
  await patchSupervisorState(app, task.id, { session: keep ? { id: result.sessionId!, stage, ai: task.ai } : null });
  if (result.sessionId && !keep) {
    const { retireRecordedSession } = await import("../../kernel/agent/session/session-cleanup.ts");
    await retireRecordedSession(app, result.sessionId, event => ctx.event(event.type, event));
  }
  return { ai: result.ai, sessionId: result.sessionId, contextUsage: result.contextUsage };
}
