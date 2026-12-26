import { seqMap } from "../../core/seq.ts";
import { consumeWorkSupplements, obsoleteWorkReportPrefix, supersededWorkReports, waitingWorkSupplements, workSupplementTask } from "./work-supplement.ts";
import { autoFollowFor } from "../../loops/supervise/auto-follow.ts";
import { wakeSupervisor } from "../../loops/supervise/supervisor.ts";
import { workAgentSpec, workCommand, type BoardDevice, type Destination } from "./work-device.ts";
import type { WorkResult, WorkRequest } from "./peer-work.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx, withinTx, dbBegun, dbTurn } from "../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { deviceLabels, findPeer, nodeId } from "../../kernel/peers/peers.ts";
import { addWorkMessage, enqueueCoordination, MAX_AGENT_WORK_RUNS, queueAgentRound, refreshWork, markRound, type AgentWork, type AssistantScope } from "./agent-work.ts";
import { addRunEvent, cancelRun, getRun, setRunOutput, type Run } from "../../kernel/agent/run/runs.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import { backendLabel, modelLabel } from "../../kernel/agent/ai/model-names.ts";

const active = "('pending','running','rejected')";
const maxAttempts = 3;
type Attempt = { runId: string; status: Run["status"]; queuedAt: string; startedAt: string | null; finishedAt: string | null; result: string | null; device: string; mode?: BoardDevice["mode"]; access?: BoardDevice["access"]; deadline?: string; key?: string; remoteRunId?: string; remoteUrl?: string; lateAt?: string };
type Verdict = { by: string; at: string; decision: Decision["decision"]; note: string };
type TaskRow = { id: string; work_id: string; seq: number; title: string; goal: string; accept: string; agent: string | null; execution: string | null; required: number; status: string; attempts: string; report: string; verdict: string | null; run_id: string; scope: string; space_id: string | null; deadline_minutes: number; deadline_at: string; created_at: string; updated_at: string };
export type TaskPlan = Destination & { boardDevice?: BoardDevice; title: string; goal: string; accept: string; agent?: string; execution?: Execution; required?: boolean; deadline_minutes?: number; spaceId?: string; scope: AssistantScope };
export type Decision = Destination & { boardDevice?: BoardDevice; task: string; decision: "accept" | "redo" | "block"; note?: string; execution?: Execution };

async function attempt(app: App, workId: string, id: string, plan: TaskPlan, by: string, note?: string, revised?: string) {
  const work = (await refreshWork(app, workId))!;
  const task = revised ?? [plan.title, plan.goal, "验收条件：" + plan.accept, note && "退回理由：" + note].filter(Boolean).join("\n\n");
  const runId = await queueAgentRound(app, work, { task, taskId: id, boardDevice: plan.boardDevice, agent: plan.agent ?? "assistant", execution: plan.execution, assistantScope: plan.scope, spaceId: plan.spaceId, queuedBy: by });
  const queuedAt = now();
  const deadline = new Date(Date.parse(queuedAt) + plan.deadline_minutes! * 60000).toISOString();
  const destination = plan.boardDevice;
  const entry: Attempt = { runId, status: "queued", queuedAt, startedAt: null, finishedAt: null, result: null,
    device: destination?.device ?? nodeId(app), ...(destination ? { mode: destination.mode, access: destination.access, deadline, key: runId } : {}) };
  if (destination?.mode === "remote")
    await run(app.db, "insert into board_peer_polls(run_id,task_id,device,seen_at,next_at,deadline) values(?,?,?,?,?,?)", runId,id,destination.device,queuedAt,queuedAt,deadline);
  await run(app.db, "update agent_work_tasks set run_id=?, report='', attempts=json_insert(attempts,'$[#]',json(?)), deadline_at=?, updated_at=? where id=?",
    runId, JSON.stringify(entry), deadline, queuedAt, id);
}

export async function dispatchBoard(app: App, work: AgentWork, plans: TaskPlan[], by: string) {
  const workId = work.askRunId;
  const ids = await tx(app.db, async () => {
    let seq = (await one<{ n: number }>(app.db, "select coalesce(max(seq),0) n from agent_work_tasks where work_id=?", workId))!.n;
    const ids = await seqMap(plans, async plan => {
      const id = newId("wt"), at = now();
      const minutes = plan.deadline_minutes ?? app.config.agents.workBoard.deadlineMinutes;
      await run(app.db, `insert into agent_work_tasks(id,work_id,seq,title,goal,accept,agent,execution,scope,space_id,required,deadline_minutes,deadline_at,created_at,updated_at)
        values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, workId, ++seq, plan.title, plan.goal, plan.accept, plan.agent ?? null, JSON.stringify(plan.execution ?? null), JSON.stringify(plan.scope), plan.spaceId ?? null, Number(plan.required !== false), minutes, at, at, at);
      await attempt(app, workId, id, { ...plan, deadline_minutes: minutes }, by);
      return id;
    });
    return ids;
  });
  await app.emit({ type: "work", workId });
  return ids;
}

const reportPageSize = 8000;
/** How long an attempt ran, as a person says it. */
const took = (ms: number) => ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`;

export function reportPage(answer: string, runId: string, offset = 0) {
  let end = offset + reportPageSize;
  if (end >= answer.length) return answer.slice(offset);
  // Keep both halves of a supplementary character on the same page.
  if (/[\uD800-\uDBFF]/.test(answer[end - 1])) end--;
  return answer.slice(offset, end) + `\n（报告续页：read_run run_id=${runId} offset=${end}）`;
}

type AttemptRow = { agent: string | null; task: string; entry: string; ai: string | null; profile_id: string | null; used: number | null; answer: string | null };
async function snapshot(app: App, workId: string, full = false, visible?: ReadonlySet<string>) {
  const rows = await all<TaskRow & { obsolete: string | null }>(app.db,
    `select t.*, s.key obsolete from agent_work_tasks t left join kv s on s.key=? || t.run_id
     where t.work_id=? order by t.seq`, obsoleteWorkReportPrefix, workId);
  // `used`: the last context snapshot; a run's token totals are usage events without it (runs/run-tokens.ts).
  const attempts = await all<AttemptRow>(app.db, `select t.id task,a.value entry,r.ai,r.profile_id,json_extract(r.input,'$.spec') agent,
    (select json_extract(data,'$.used') from run_events where run_id=r.id and type='usage' and json_type(data,'$.used') in ('integer','real') order by seq desc limit 1) used,
    ${full ? `case when r.id=t.run_id and json_extract(a.value,'$.status')='done' then substr(json_extract(r.output,'$.answer'),1,${reportPageSize + 1}) end` : "null"} answer
    from agent_work_tasks t join json_each(t.attempts) a left join runs r on r.id=json_extract(a.value,'$.runId') where t.work_id=? order by t.seq,a.key`, workId);
  const device = deviceLabels(app);
  return seqMap(rows.filter(t => !visible || visible.has(t.run_id) && (JSON.parse(t.attempts) as Attempt[]).every(a => visible.has(a.runId))), async t => {
    const history = await seqMap(attempts.filter(a => a.task === t.id), async a => {
      const e: Attempt = JSON.parse(a.entry);
      const end = Date.parse(e.finishedAt ?? now());
      const ai = a.ai ? JSON.parse(a.ai) as Run["ai"] : null;
      const { local, device: deviceName } = device(e.device, e.mode ? e.device : undefined);
      return { ...e, device: e.mode ? e.device : deviceName, deviceName, local, agent: a.agent,
        ai, backend: ai?.profile ?? a.profile_id, model: ai?.model ?? null, modelLabel: ai?.model ? await modelLabel(ai.model, ai.profile) : null, used: a.used,
        queuedMs: (e.startedAt ? Date.parse(e.startedAt) : end) - Date.parse(e.queuedAt), executionMs: e.startedAt ? end - Date.parse(e.startedAt) : 0 };
    });
    const report = t.obsolete && (t.status === "done" || t.status === "failed")
      ? "补查未完成，原报告早于发起人的补充，不能接受。" + (history.length >= maxAttempts ? "重做次数已用完，请标为阻塞。" : "")
      : t.report;
    return { id: t.id, workId, seq: t.seq, title: t.title, goal: t.goal, accept: t.accept, agent: t.agent, required: !!t.required,
      execution: t.execution ? JSON.parse(t.execution) : null, status: t.status, attempts: history, report,
      verdict: t.verdict ? JSON.parse(t.verdict) as Verdict : null, deadlineAt: t.deadline_at, createdAt: t.created_at, updatedAt: t.updated_at,
      ...(full ? { obsolete: !!t.obsolete, answer: t.obsolete ? undefined : attempts.find(a => a.task === t.id && a.answer)?.answer } : {}) };
  });
}

export async function readBoard(app: App, id: string, visible?: ReadonlySet<string>) {
  const tasks = await snapshot(app, id, false, visible);
  if (!tasks.length) throw new HttpError(404, "找不到任务板");
  const work = (await refreshWork(app, id))!;
  // A second attempt means the coordinator requested a redo or the sender requested a recheck.
  const required = tasks.filter(t => t.required || t.attempts.length > 1);
  const status = required.some(t => ["pending","running","rejected"].includes(t.status)) ? "running"
    : required.some(t => t.status === "done" || t.status === "failed") ? "review" : "summarized";
  return { workId: id, title: work.title, askRunId: id, rootConversationId: work.rootConversationId, workConversationId: work.workConversationId, status, tasks };
}

// Called inside the same write transaction as settlement. Clearing notice consumes this wave once.
async function coordinateIfReady(app: App, workId: string) {
  if (await one(app.db, `select 1 from agent_work_tasks where work_id=? and (required=1 or json_extract(attempts,'$[1].runId') is not null) and status in ${active} limit 1`, workId)) return;
  if (!(await run(app.db, "update agent_work_tasks set notice=0 where work_id=? and notice=1", workId)).changes) return;
  const tasks = await snapshot(app, workId, true);
  const work = (await refreshWork(app, workId))!;
  const reports = tasks.map(t => {
    const heading = `# ${t.seq}. ${t.title}（${t.id}，${t.status}）`;
    if (t.status === "accepted" || t.status === "blocked")
      return `${heading}\n已有决定：${t.status === "accepted" ? "接受" : "阻塞"} ${t.verdict?.note ?? ""}`;
    if (t.status === "cancelled") return heading;
    if (t.status !== "done" && t.status !== "failed") return `${heading}\n可选块仍在执行，本轮可先汇总必选结果。`;
    const a = t.attempts.at(-1)!;
    const limit = t.obsolete && work.runs >= MAX_AGENT_WORK_RUNS ? `工作已达 ${MAX_AGENT_WORK_RUNS} 轮上限。` : "";
    // model-id-ok: a.agent / t.agent 是 Agent 档案名（assistant 等），不是后端；后端和模型都写名字
    return `${heading}\n本轮验收 ID：${t.id}\n验收条件：${t.accept}\n执行：${a.deviceName} ${a.mode === "remote" ? "在对方跑" : a.mode === "borrow" ? "借后端" : "本机"} · ${a.agent ?? t.agent ?? "临时助手"} · ${backendLabel(a.backend) || "未知后端"} · ${a.modelLabel ?? "未知模型"} · 用时 ${took(a.executionMs)}\n报告（运行 ${a.runId}）：\n${reportPage(t.answer || t.report, a.runId)}${limit}`;
  });
  const text = [`任务板 ${workId}。请对标有“本轮验收 ID”的块用 work_review 提交决定。退回重做后结束本轮；其余情况验收完即可向本人汇总，每个论断注明来自哪一块。`, ...reports].join("\n\n");
  const msg = await addWorkMessage(app, work, { role: "assistant", text, meta: { command: true, board: workId } });
  const task = await autoFollowFor(app, "agentWork", workId);
  if (task) {
    await wakeSupervisor(app, task.id, `任务板 ${workId} 的必选块已收齐，请用 work_status 查看结果，按验收条件用 work_review 提交决定。`);
    return;
  }
  // One obsolete source would suppress the entire turn, including reports from unrelated tasks.
  const sources = tasks.filter(t => !t.obsolete && t.attempts.at(-1)?.finishedAt).map(t => t.attempts.at(-1)!.runId);
  await enqueueCoordination(app, work, msg, sources, `验收：${work.title}`);
}

async function finishAttempt(app: App, t: TaskRow, status: string, report: string, at = now()) {
  await run(app.db, `update agent_work_tasks set status=?, report=?, updated_at=?, attempts=json_set(attempts,'$[#-1].status',?,'$[#-1].finishedAt',?,'$[#-1].result',?) where id=?`,
    status, truncate(report, 2000), at, status, at, truncate(report, 2000), t.id);
  const work = (await refreshWork(app, t.work_id))!;
  await markRound(app, work, t.run_id, status === "done" ? "done" : "failed");
}

/** The old attempt is kept as history. Its verdict is no longer the current output of this block. */
export async function queueSettledBoardSupplement(app: App, worker: Run) {
  if (!["done","failed"].includes(worker.status)) return;
  return withinTx(app.db, async () => {
    const t = await one<TaskRow>(app.db, "select * from agent_work_tasks where run_id=? and status in ('done','failed')", worker.id);
    if (!t) return;
    const additions = await waitingWorkSupplements(app, worker);
    if (!additions.length) return;
    const work = await refreshWork(app, t.work_id);
    if (!work) return;
    if ((JSON.parse(t.attempts) as Attempt[]).length >= maxAttempts || work.runs >= MAX_AGENT_WORK_RUNS) {
      // The original review may already be queued. It will be skipped now that this report is obsolete.
      await consumeWorkSupplements(app, worker, additions);
      await run(app.db, "update agent_work_tasks set notice=1 where id=?", t.id);
      await coordinateIfReady(app, t.work_id);
      return true;
    }
    try {
      // A recheck inherits the worker that actually ran, including a borrowed backend's read-only scope.
      await attempt(app, t.work_id, t.id, { ...t, agent: String(worker.input.spec ?? t.agent ?? "assistant"),
        boardDevice: worker.input.boardDevice as BoardDevice | undefined, execution: JSON.parse(t.execution ?? "null") ?? undefined,
        scope: JSON.parse(t.scope), required: !!t.required, spaceId: t.space_id ?? undefined, deadline_minutes: t.deadline_minutes }, additions.at(-1)!.coordinatorId, undefined, workSupplementTask(worker, additions));
      await run(app.db, "update agent_work_tasks set status='rejected', verdict=null, notice=1 where id=?", t.id);
      await consumeWorkSupplements(app, worker, additions);
      return true;
    } catch { return; }
  });
}

export async function settleBoardRun(app: App, r: Run) {
  const workId = String(r.input.agentWorkId);
  await tx(app.db, async () => {
    const t = await one<TaskRow>(app.db, `select * from agent_work_tasks where run_id=? and status in ${active}`, r.id);
    if (!t) {
      const p = await one<Poll>(app.db,"select * from board_peer_polls where run_id=?",r.id);
      if (p) await recordLate(app,p);
      return;
    }
    const late = (r.finishedAt ?? now()) >= t.deadline_at;
    await finishAttempt(app, t, late ? "failed" : r.status, late ? "超时" : String(r.error || r.output.answer || (r.status === "cancelled" ? "已取消" : "（没有输出）")), r.finishedAt ?? now());
    if (!await queueSettledBoardSupplement(app, r)) await coordinateIfReady(app, workId);
  });
  await app.emit({ type: "work", workId });
}

export async function reviewBoard(app: App, workId: string, decisions: Decision[], by: string) {
  await tx(app.db, async () => {
    for (const d of decisions) {
      const t = await one<TaskRow>(app.db, "select * from agent_work_tasks where work_id=? and id=?", workId, d.task);
      if (!t || !["done","failed","cancelled"].includes(t.status)) throw new HttpError(400, "只能验收本板已结束的块");
      if (d.decision === "accept" && await supersededWorkReports(app, [t.run_id])) throw new HttpError(409, "这份报告早于发起人的补充，等相关块复核后再验收");
      const at = now();
      const verdict: Verdict = { by, at, decision: d.decision, note: d.note ?? "" };
      const status = { redo: "rejected", block: "blocked", accept: "accepted" }[d.decision];
      await run(app.db, "update agent_work_tasks set status=?, verdict=?, updated_at=? where id=?", status, JSON.stringify(verdict), at, t.id);
      if (d.decision === "redo") {
        if (JSON.parse(t.attempts).length >= maxAttempts) throw new HttpError(400, `每块最多重做 ${maxAttempts - 1} 次，请接受或标阻塞`);
        const execution = d.device === "local" ? d.execution : d.execution ?? JSON.parse(t.execution ?? "null") ?? undefined;
        await run(app.db, "update agent_work_tasks set notice=1, execution=? where id=?", JSON.stringify(execution ?? null), t.id);
        const agent = d.boardDevice?.mode === "remote" ? t.agent ?? undefined : workAgentSpec(app, t.agent ?? undefined, t.space_id!)?.name ?? "assistant";
        await attempt(app, workId, t.id, { ...t, required: !!t.required, agent, scope: JSON.parse(t.scope), spaceId: t.space_id ?? undefined, execution, boardDevice: d.boardDevice }, by, d.note);
      }
    }
  });
  await app.emit({ type: "work", workId });
}

export async function cancelBoard(app: App, workId: string, task?: string, attemptId?: string) {
  await tx(app.db, async () => {
    const rows = await all<TaskRow>(app.db, `select * from agent_work_tasks where work_id=? ${task ? "and id=?" : ""}`, workId, ...(task ? [task] : []));
    if (!rows.length) throw new HttpError(404, "找不到任务板或子任务");
    for (const t of rows.filter(t => (!attemptId || t.run_id === attemptId) && ["pending","running","rejected"].includes(t.status))) {
      await stopBoardRun(app, t);
      await finishAttempt(app, t, "cancelled", "已取消");
    }
    await coordinateIfReady(app, workId);
  });
  await app.emit({ type: "work", workId });
}

// Only live tasks are indexed here. Repair the gap between a run settling and the board consuming it.
export async function maintainBoards(app: App, restart = false) {
  if (!restart) { void dbTurn(() => pollBoardPeers(app)).catch(e => console.warn("设备任务轮询失败", e.message)); await dbBegun(); }
  if (!restart && !await one(app.db, `select 1 from agent_work_tasks where status in ${active} and deadline_at<=? limit 1`, now())) return;
  const changed = await tx(app.db, async () => {
    // Read the current attempt under the write lock: another process may have just retried it.
    const rows = await all<TaskRow & { state: string | null; ended: string | null; answer: string | null; error: string | null }>(app.db,
      `select t.*,r.status state,r.finished_at ended,substr(json_extract(r.output,'$.answer'),1,2000) answer,r.error
       from agent_work_tasks t left join runs r on r.id=t.run_id where t.status in ${active}
       ${restart ? "and (r.id is null or (r.status!='queued' and json_extract(r.input,'$.boardDevice.mode') is not 'remote') or t.deadline_at<=?)" : "and t.deadline_at<=? limit 100"}`, now());
    const boards = new Set<string>();
    for (const t of rows) {
      const ended = t.state && ["done","failed","cancelled"].includes(t.state);
      const timeout = (t.ended ?? now()) >= t.deadline_at;
      const report = timeout ? "超时" : ended ? t.error || t.answer || "已结束" : "服务重启";
      if (!ended && t.state) await stopBoardRun(app, t, { error: report, interrupted: restart && t.state === "running" });
      await finishAttempt(app, t, ended && !timeout ? t.state! : "failed", report, t.ended ?? now());
      // A restart may have interrupted the worker or its settlement. Recheck marked reports before review.
      if (t.state && t.state !== "cancelled" && await supersededWorkReports(app, [t.run_id]))
        await queueSettledBoardSupplement(app, await getRun(app, t.run_id));
      boards.add(t.work_id);
    }
    for (const id of boards) await coordinateIfReady(app, id);
    return boards;
  });
  for (const workId of changed) await app.emit({ type: "work", workId });
}

type Poll = { run_id: string; task_id: string; device: string; remote_run: string | null; seen_at: string; deadline: string };
async function stopBoardRun(app: App, task: TaskRow, failure?: { error: string; interrupted: boolean }) {
  if ((JSON.parse(task.attempts) as Attempt[]).at(-1)?.mode === "remote") {
    await run(app.db, "update board_peer_polls set next_at=? where run_id=?", now(),task.run_id);
  } else {
    await cancelRun(app, task.run_id);
    // Local workers, including those borrowing a backend, keep their slot until they exit.
    if (!failure?.interrupted) return;
  }
  const status = failure ? "failed" : "cancelled";
  await run(app.db, "update runs set status=?,error=?,finished_at=? where id=?", status, failure?.error ?? null, now(), task.run_id);
  await app.emit({ type: "run", runId: task.run_id, status });
}

async function current(app: App, p: Poll) {
  return one<TaskRow>(app.db, `select * from agent_work_tasks where id=? and run_id=? and status in ${active}`, p.task_id,p.run_id);
}

async function recordLate(app: App, p: Poll) {
  await run(app.db, `update agent_work_tasks set attempts=json_set(attempts,
    '$[' || (select key from json_each(attempts) where json_extract(value,'$.runId')=?) || '].lateAt',?)
    where id=?`, p.run_id,now(),p.task_id);
}

async function endPeer(app: App, p: Poll, status: Run["status"], answer: string, result?: WorkResult) {
  await tx(app.db, async () => {
    const t = await current(app,p);
    if (!t || now() >= t.deadline_at) {
      if (result) await recordLate(app,p);
      return;
    }
    if (result?.usage) await addRunEvent(app,p.run_id,"usage",{ ...result.usage, used: result.used ?? result.usage.input + result.usage.output });
    else if (result?.used != null) await addRunEvent(app,p.run_id,"usage",{used:result.used});
    if (result?.ai) {
      const ai = { ...result.ai, profile: `peer:${p.device}:${result.ai.profile}` };
      await run(app.db,"update runs set ai=?,profile_id=? where id=?",JSON.stringify(ai),ai.profile,p.run_id);
    }
    await setRunOutput(app,p.run_id,{ answer });
    await run(app.db, "update runs set status=?,finished_at=?,error=? where id=?",status,now(),status === "failed" ? answer : null,p.run_id);
    await finishAttempt(app,t,status,answer);
    await coordinateIfReady(app,t.work_id);
    await app.emit({ type: "work", workId: t.work_id });
    await app.emit({ type: "run", runId: p.run_id, status });
  });
}

async function pollPeer(app: App, p: Poll) {
  const drop = () => run(app.db,"delete from board_peer_polls where run_id=?",p.run_id);
  const key = { key: p.run_id };
  const task = await current(app,p);
  if (!task || now() >= p.deadline) {
    if (!task) {
      const stopped = await workCommand<{ status: Run["status"] }>(app,p.device,"work-cancel",key);
      if (stopped.status === "running" || stopped.status === "queued") return;
      if (stopped.status !== "cancelled") await recordLate(app,p);
      await drop();
    }
    return;
  }
  if (!p.remote_run) {
    const claimed = await tx(app.db, async () => {
      const local = await getRun(app,p.run_id);
      if (local.status === "running") return true;
      const live = (await one<{ n: number }>(app.db,"select count(*) n from runs where parent_id=? and status='running' and json_extract(input,'$.boardTaskId') is not null",local.parentId))!.n;
      if (live >= app.config.agents.workBoard.concurrency) return false;
      await run(app.db,"update runs set status='running' where id=? and status='queued'",p.run_id);
      return true;
    });
    if (!claimed) return;
    const local = await getRun(app,p.run_id);
    const exec = local.input.execution as Execution | undefined;
    const req: WorkRequest = { ...key, from: nodeId(app), space: local.spaceId!, goal: String(local.input.task), accept: task.accept,
      access: (local.input.boardDevice as BoardDevice).access, deadline: p.deadline, agent: String(local.input.spec), model: exec?.model, effort: exec?.effort };
    const accepted = await workCommand<{runId: string}>(app,p.device,"work-accept",req);
    await run(app.db,"update board_peer_polls set remote_run=?, seen_at=? where run_id=?",accepted.runId,now(),p.run_id);
    const peer = findPeer(app,p.device);
    const url = peer?.url && !peer.via ? peer.url.replace(/\/$/,"") + "/#/runs/" + encodeURIComponent(accepted.runId) : null;
    await run(app.db,`update agent_work_tasks set attempts=json_set(attempts,'$[#-1].remoteRunId',?,'$[#-1].remoteUrl',?) where run_id=?`,accepted.runId,url,p.run_id);
  }
  const result = await workCommand<WorkResult>(app,p.device,"work-status",key);
  if (!await current(app,p) || now() >= p.deadline) {
    if (result.finishedAt) { await recordLate(app,p); await drop(); }
    else await run(app.db,"update board_peer_polls set next_at=? where run_id=?",now(),p.run_id);
    return;
  }
  await run(app.db,"update board_peer_polls set seen_at=? where run_id=?",now(),p.run_id);
  if (result.startedAt) {
    await run(app.db,"update runs set status='running', started_at=? where id=? and started_at is null",result.startedAt,p.run_id);
    await run(app.db,`update agent_work_tasks set status='running', attempts=json_set(attempts,'$[#-1].status','running','$[#-1].startedAt',?) where run_id=?`,result.startedAt,p.run_id);
  }
  if (!result.finishedAt) return;
  const { collectPeerEvidence } = await import("../../loops/studies/remote.ts");
  const { taken, notes } = await collectPeerEvidence(app,p.run_id,p.device,result);
  if (!await current(app,p) || now() >= p.deadline) { await recordLate(app,p); return; }
  const answer = [result.error || result.answer,...taken.made.map(a => `[${a.name}](${a.url})`),...notes].filter(Boolean).join("\n");
  await endPeer(app,p,result.status,answer,result);
  await drop();
}

// Claim a bounded due batch before any network I/O. A crashed process loses its lease.
export async function pollBoardPeers(app: App) {
  // Checked before taking the write lock: this runs every 2 seconds and is nearly always empty.
  if (!await one(app.db, "select 1 from board_peer_polls where next_at<=? limit 1", now())) return;
  const { PEER_LOST_MS } = await import("../../loops/studies/remote.ts");
  const batch = await tx(app.db, async () => {
    const due = await all<Poll>(app.db,"select * from board_peer_polls where next_at<=? order by next_at limit 4",now());
    for (const p of due) await run(app.db,"update board_peer_polls set next_at=? where run_id=?",new Date(Date.now()+60000).toISOString(),p.run_id);
    return due;
  });
  await Promise.all(batch.map(async p => dbTurn(async () => {
    try { await pollPeer(app,p); }
    catch (e) {
      const refused = e instanceof HttpError && e.status < 500;
      const lost = Date.now() - Date.parse(p.seen_at) >= PEER_LOST_MS;
      if (await current(app,p) && (refused || lost)) {
        await endPeer(app,p,"failed",refused ? (e as Error).message : `与 ${p.device} 失联超过一小时`);
        if (refused) await run(app.db,"delete from board_peer_polls where run_id=?",p.run_id);
      } else if (!await current(app,p) && e instanceof HttpError && e.status === 404)
        await run(app.db,"delete from board_peer_polls where run_id=?",p.run_id);
    } finally {
      await run(app.db,"update board_peer_polls set next_at=? where run_id=?",new Date(Date.now()+10000).toISOString(),p.run_id);
    }
  })));
}
