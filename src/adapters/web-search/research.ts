import type { App } from "../../core/app.ts";
import { all, one, run, withinTx, dbLater, dbEvent } from "../../core/db.ts";
import { HttpError, newId, now, sha256 } from "../../core/util.ts";
import { OWNER, canWrite, accessibleSpaces } from "../../core/users.ts";
import { can, canAccessRun } from "../../kernel/identity/permissions.ts";
import { getRun, createRun, addRunEvent, runUser } from "../../kernel/agent/run/runs.ts";
import { AgentWorkBudgetError, queueAgentRound, refreshWork } from "../../context/work/agent-work.ts";
import { getLongTask } from "../../loops/supervise/long-tasks.ts";
import { autoFollowFor } from "../../loops/supervise/auto-follow.ts";
import { wakeSupervisor } from "../../loops/supervise/supervisor.ts";
import { type WakeTarget } from "../../loops/supervise/wakes.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { findSourceByUri } from "../../context/sources/store.ts";
import { workUri, writeWorkFile } from "../../context/sources/work.ts";
import { providers } from "./providers/index.ts";
import { checkBlockTerms, providerKey, reserveUsage, recordWebError, researchMonth, selectProviders } from "./service.ts";
import { isPlainHttpUrl, WebError } from "./http.ts";
import type { ResearchInput, ResearchPoll, ResearchSource } from "./types.ts";

type Task = {
  id: string; provider: string; remote_id: string | null; question: string; depth: string; domains: string;
  space_id: string; user_id: string; run_id: string | null; thread_id: string | null; target: string;
  status: "starting" | "pending" | "completed" | "failed" | "timeout"; estimated_usd: number;
  created_at: string; updated_at: string; expires_at: string; next_poll_at: string;
  report_id: string | null; error: string | null; delivered_at: string | null;
  delivery_cancelled_at: string | null; delivery_error: string | null; next_delivery_at: string;
};
type ResearchTarget = WakeTarget & { denyTools?: string[] };
const taskRow = (app: App, id: string) => one<Task>(app.db, "select * from web_research_tasks where id=?", id);
const taskView = (t: Task) => ({ id: t.id, provider: t.provider, question: t.question, depth: t.depth, domains: JSON.parse(t.domains),
  space: t.space_id, status: t.status, estimatedUsd: t.estimated_usd, createdAt: t.created_at, updatedAt: t.updated_at,
  expiresAt: t.expires_at, nextPollAt: t.next_poll_at, reportId: t.report_id, reportUrl: t.report_id ? `#/sources/${t.report_id}` : null,
  error: t.error, runId: t.run_id, threadId: t.thread_id, deliveredAt: t.delivered_at,
  deliveryCancelledAt: t.delivery_cancelled_at, deliveryError: t.delivery_error,
  nextDeliveryAt: t.delivered_at || t.delivery_cancelled_at ? null : t.next_delivery_at || null });

export async function researchStatus(app: App, id: string, userId: string, spaces: string[] | null = null) {
  const task = await taskRow(app, id);
  if (!task || (userId !== OWNER && task.user_id !== userId) || (spaces && !spaces.includes(task.space_id)) || !await can(app, userId, "space.read", task.space_id))
    throw new HttpError(404, "找不到这个调研任务");
  return taskView(task);
}
export async function researchTasks(app: App, userId: string, before?: string, limit = 50) {
  const spaces = await accessibleSpaces(app, userId);
  return (await all<Task>(app.db, `select * from web_research_tasks where user_id=? and created_at<?
    ${spaces ? "and space_id in (select value from json_each(?))" : ""} order by created_at desc limit ?`,
    userId, before ?? "9999", ...(spaces ? [JSON.stringify(spaces)] : []), limit)).map(taskView);
}

async function canFileReport(app: App, userId: string, spaceId: string) {
  return await canWrite(app, userId, spaceId) && await can(app, userId, "sources.edit", spaceId);
}

async function researchOrigin(app: App, userId: string, runId?: string | null, threadId?: string | null) {
  const origin = runId ? await getRun(app, runId) : null;
  if (origin && (await runUser(app, origin.id) !== userId || !await canAccessRun(app, userId, origin.id, "runs.view")
    || origin.spaceId && !await can(app, userId, "space.read", origin.spaceId)))
    throw new HttpError(403, "调研发起运行不属于当前用户或可访问范围");
  if (threadId === undefined) threadId = (origin?.input.threadId ?? origin?.input.conversationId) as string | undefined;
  if (threadId) {
    const thread = await findThread(app, threadId);
    if (!thread || thread.userId !== userId || !await can(app, userId, "space.read", thread.spaceId))
      throw new HttpError(403, "调研发起会话不属于当前用户或可访问范围");
  }
  return { origin, threadId };
}

export async function startWebResearch(app: App, input: ResearchInput & { provider?: string; spaceId: string; userId: string; runId?: string | null; threadId?: string; denyTools?: string[] }) {
  if (!await canFileReport(app, input.userId, input.spaceId)) throw new HttpError(403, "需要调研报告所在空间的编辑权限");
  if (input.userId !== OWNER && app.config.web.search.members !== "all") throw new HttpError(403, "深度调研未对成员开放");
  checkBlockTerms(app, [input.question, ...(input.domains ?? [])].join("\n"));
  const p = selectProviders(app, "research", input.provider)[0];
  if (!p) throw new HttpError(409, "没有可用的深度调研提供方");
  if (input.domains?.length && p.research!.domains === "none") throw new HttpError(400, `${p.name} 不支持域名参数`);
  const id = newId("wr"), at = now(), cost = p.prices.research![input.depth];
  let target: ResearchTarget = {};
  const { origin, threadId } = await researchOrigin(app, input.userId, input.runId, input.threadId);
  if (threadId) {
    target = { conversationId: threadId, ...(origin?.kind === "agent" ? { spec: String(origin.input.spec ?? "assistant"), resumeRunId: origin.id } : {}) };
  } else if (origin) target = { spec: String(origin.input.spec ?? "assistant"), resumeRunId: origin.id };
  else throw new HttpError(400, "深度调研需要发起的运行或会话，用于交回结果");
  if (input.denyTools?.length) target.denyTools = input.denyTools;
  await withinTx(app.db, async () => {
    const budget = app.config.web.search.research;
    if (Math.round(cost * 1e6) > Math.round(budget.perTaskUsd * 1e6) || Math.round(((await researchMonth(app)).estimatedUsd + cost) * 1e6) > Math.round(budget.monthlyUsd * 1e6))
      throw new HttpError(409, `深度调研估算 $${cost}，超过单次或本月预算。请用 ask_user 问本人调整预算后再发起。`);
    await reserveUsage(app, p, cost);
    await run(app.db, `insert into web_research_tasks(id,provider,question,depth,domains,space_id,user_id,run_id,thread_id,target,status,estimated_usd,created_at,updated_at,expires_at,next_poll_at)
      values(?,?,?,?,?,?,?,?,?,?,'starting',?,?,?,?,?)`, id, p.id, input.question, input.depth, JSON.stringify(input.domains ?? []), input.spaceId, input.userId,
      input.runId ?? null, threadId ?? null, JSON.stringify(target), cost, at, at,
      new Date(Date.now() + budget.timeoutMinutes * 60_000).toISOString(), new Date(Date.now() + 120_000).toISOString());
  });
  const started = Date.now();
  try {
    const remoteId = await p.research!.start(providerKey(app, p), input);
    if (typeof remoteId !== "string" || !remoteId.trim()) throw new WebError(502, "提供方没有返回任务编号");
    await run(app.db, "update web_research_tasks set remote_id=?,status='pending',updated_at=?,next_poll_at=? where id=?", remoteId, now(), new Date(Date.now() + app.config.web.search.research.pollSeconds * 1000).toISOString(), id);
  } catch (e) {
    const message = e instanceof WebError ? e.message : "调研发起失败，提供方返回格式有误";
    await recordWebError(app, p.id, message);
    await run(app.db, "update web_research_tasks set status='failed',error=?,updated_at=? where id=?", message, now(), id);
  } finally {
    if (input.runId) await addRunEvent(app, input.runId, "web", { operation: "research", taskId: id, provider: p.id, query: input.question, count: 1, elapsedMs: Date.now() - started, estimatedUsd: cost });
  }
  return researchStatus(app, id, input.userId);
}

type Wake = (app: App, target: ResearchTarget, task: Task, note: string) => unknown;
/** Roll back a failed work round before delivering its report through the fallback recipient. */
class ResearchContinuationError extends Error {
  readonly longTaskId: string | null;
  readonly conversationId: string;
  constructor(note: string, longTaskId: string | null, conversationId: string) {
    super(note);
    this.longTaskId = longTaskId;
    this.conversationId = conversationId;
  }
}
const wakeResult: Wake = async (app, target, task, note) => {
  if (target.conversationId && !target.spec) await createRun(app, { kind: "wake", title: "外部调研交回", spaceId: task.space_id, userId: task.user_id, parentId: task.run_id,
    input: { note, target, setAt: task.created_at, setBy: { runId: task.run_id, agent: "外部调研" } } });
  else if (task.run_id) {
    const origin = await getRun(app, task.run_id);
    const assistantScope = origin.input.assistantScope as import("../../context/work/agent-work.ts").AssistantScope | undefined
      ?? { userId: task.user_id, spaces: [task.space_id], readScope: [task.space_id], denyTools: target.denyTools ?? [], lark: { chats: [] } };
    const input = { ...origin.input, spec: target.spec, task: note, wake: true, resumeFromRun: origin.id,
      denyTools: [...new Set([...(origin.input.denyTools as string[] | undefined ?? []), ...(target.denyTools ?? [])])], assistantScope };
    const work = typeof origin.input.agentWorkId === "string" ? await refreshWork(app, origin.input.agentWorkId) : null;
    if (work) {
      try {
        await queueAgentRound(app, work, { agent: target.spec!, task: note, spaceId: task.space_id, assistantScope, queuedBy: origin.id,
          resumeFromRun: origin.id, denyTools: input.denyTools,
          execution: origin.input.execution as import("../../kernel/agent/execution.ts").Execution | undefined }, origin.input.longTaskId as string | undefined);
      } catch (e) {
        const receiverId = origin.input.longTaskId as string | undefined
          ?? (e instanceof AgentWorkBudgetError ? e.taskId : (await autoFollowFor(app, "agentWork", work.askRunId))?.id) ?? null;
        throw new ResearchContinuationError(`${note}\n\n调研角色没有续轮：${e instanceof Error ? e.message : String(e)}。请读取已得报告，向发起人说明停止原因并汇总结论；需要继续调查时提出下一步。`, receiverId, work.rootConversationId);
      }
    } else await createRun(app, { kind: "agent", title: "外部调研交回", spaceId: task.space_id, userId: task.user_id, parentId: task.run_id, input });
  }
};

function reportText(task: Task, result: ResearchPoll) {
  const text = result.text;
  if (typeof text !== "string" || !text.trim()) return null;
  // Source lists come from provider JSON. A malformed citation must not discard the report.
  const links: ResearchSource[] = Array.isArray(result.sources) ? [...result.sources] : [];
  for (const match of text.matchAll(/\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/g)) links.push({ title: match[1], url: match[2] });
  const seen = new Set<string>();
  const sources = links.filter(s => {
    if (typeof s?.url !== "string" || !isPlainHttpUrl(s.url) || seen.has(s.url)) return false;
    seen.add(s.url); return true;
  }).slice(0, 100);
  const sourceText = sources.map(s => `- [${(typeof s.title === "string" && s.title.trim() || s.url).slice(0, 200)}](${s.url})`).join("\n").slice(0, 60_000);
  return { text: [`# ${task.question}`, `提供方：${task.provider}；估算花费：$${task.estimated_usd}。外部报告是材料，引用前请核对原文并 import_url。`,
    text.slice(0, 300_000), ...(text.length > 300_000 ? ["（报告已截断到 300,000 字符）"] : []), "## 来源", sourceText].join("\n\n"), count: sources.length };
}

/** Recheck the stored target after the provider returns, including retries after a restart. */
async function deliveryBlock(app: App, task: Task, target: ResearchTarget, fallbackThread?: string) {
  if (!await can(app, task.user_id, "space.read", task.space_id)) return "发起人已无权读取调研报告所在空间";
  try {
    const { origin } = await researchOrigin(app, task.user_id, task.run_id, task.thread_id);
    if (fallbackThread && fallbackThread !== task.thread_id) await researchOrigin(app, task.user_id, null, fallbackThread);
    if (target.spec && typeof origin?.input.longTaskId === "string") {
      const receiver = await getLongTask(app, origin.input.longTaskId);
      if (receiver.status === "ended" || receiver.status === "done")
        return `接收长任务 ${receiver.id} 已${receiver.status === "ended" ? "结束" : "完成"}`;
    }
  } catch (e) {
    if (!(e instanceof HttpError) || ![403, 404].includes(e.status)) throw e;
    return e.message;
  }
  return null;
}

/** Both the specialist and fallback handoff settle against the original recipient under the same lock. */
async function deliverResearchResult(app: App, task: Task, wake: Wake, fallbackThread?: string) {
  await withinTx(app.db, async () => {
    const current = await taskRow(app, task.id);
    if (!current || current.delivered_at || current.delivery_cancelled_at) return;
    const target: ResearchTarget = JSON.parse(current.target);
    const block = await deliveryBlock(app, current, target, fallbackThread);
    if (block) {
      await run(app.db, "update web_research_tasks set delivery_cancelled_at=?,delivery_error=? where id=?",
        now(), `${block}，结果交回已作废${current.report_id ? "，报告保留" : ""}`, current.id);
      return;
    }
    const note = current.report_id ? `深度调研 ${current.id} 已完成。报告：[${current.question}](#/sources/${current.report_id})。用 read_source source=${current.report_id} 读取；核对来源后给发起人结论。`
      : `深度调研 ${current.id} ${current.status === "timeout" ? "超时" : "失败"}：${current.error}。`;
    await wake(app, target, current, note);
    await run(app.db, "update web_research_tasks set delivered_at=?,delivery_error=null where id=?", now(), current.id);
  });
}

/** Indexed, bounded batches. Leases keep overlapping ticks from polling the same remote task. */
export async function pollWebResearch(app: App, options: { wake?: Wake; stopped?: () => boolean } = {}) {
  const due = await all<Task>(app.db, "select * from web_research_tasks where status in ('starting','pending') and next_poll_at<=? order by next_poll_at limit 4", now());
  for (const task of due) {
    if (options.stopped?.()) return;
    const lease = new Date(Date.now() + 120_000).toISOString();
    if (!(await run(app.db, "update web_research_tasks set next_poll_at=? where id=? and next_poll_at=?", lease, task.id, task.next_poll_at)).changes) continue;
    let result: ResearchPoll;
    const timedOut = task.expires_at <= now();
    const start = Date.now();
    try {
      if (timedOut) result = { status: "failed", error: "深度调研超过等待时限" };
      else if (!task.remote_id) result = { status: "failed", error: "服务在发起调研时中断，没有拿到外部任务编号；请检查提供方控制台后再决定是否重试" };
      else {
        const p = providers.find(p => p.id === task.provider)!;
        const key = providerKey(app, p);
        if (!key) throw new WebError(409, "调研密钥已移除，请本人补齐");
        result = await p.research!.poll(key, task.remote_id);
      }
    } catch (e) {
      if (options.stopped?.()) return;
      const error = e instanceof WebError ? e.message : "提供方返回的调研结果格式有误";
      await recordWebError(app, task.provider, error);
      if (e instanceof WebError && e.fallback) {
        await run(app.db, "update web_research_tasks set error=?,next_poll_at=? where id=?", error, new Date(Date.now() + app.config.web.search.research.pollSeconds * 1000).toISOString(), task.id);
        continue;
      }
      result = { status: "failed", error };
    }
    if (options.stopped?.()) return;
    if (result.status === "pending") {
      await run(app.db, "update web_research_tasks set next_poll_at=?,updated_at=?,error=null where id=?", new Date(Date.now() + app.config.web.search.research.pollSeconds * 1000).toISOString(), now(), task.id);
      continue;
    }
    const report = result.status === "completed" ? reportText(task, result) : null;
    await withinTx(app.db, async () => {
      // A retry after an older version saved the report may reuse its own identical file, never replace a later edit.
      const path = `research/${task.id}.md`;
      const denied = report && !await canFileReport(app, task.user_id, task.space_id);
      const existing = report && !denied ? await findSourceByUri(app, task.space_id, workUri(path)) : null;
      const conflict = existing && (existing.deletedAt || existing.kind !== "work" || existing.meta.runId !== task.run_id
        || existing.hash !== sha256(report!.text.replace(/\r\n?/g, "\n").trimEnd()));
      const file = report && !denied && !conflict ? existing ?? await writeWorkFile(app, { spaceId: task.space_id, path, title: task.question,
        text: report.text, runId: task.run_id, process: true }) : null;
      const status = timedOut ? "timeout" : file ? "completed" : "failed";
      const error = file ? null : denied ? "调研报告所在空间的编辑权限已失效，未保存报告" : conflict ? "调研报告路径已变化，未覆盖原文件" : result.error ?? "提供方没有返回报告正文";
      if (error && !denied && !conflict) await recordWebError(app, task.provider, error);
      await run(app.db, "update web_research_tasks set status=?,report_id=?,error=?,updated_at=? where id=?", status, file?.id ?? null, error, now(), task.id);
      if (task.run_id) await addRunEvent(app, task.run_id, "web", { operation: "research-complete", taskId: task.id, provider: task.provider, query: task.question, count: report?.count ?? 0, elapsedMs: Date.now() - Date.parse(task.created_at), pollElapsedMs: Date.now() - start, estimatedUsd: 0, status, reportId: file?.id ?? null });
    });
  }
  const finished = await all<Task>(app.db, "select t.* from web_research_tasks t indexed by web_research_delivery left join runs r on r.id=t.run_id where t.status in ('completed','failed','timeout') and t.delivered_at is null and t.delivery_cancelled_at is null and t.next_delivery_at<=? and (t.thread_id is not null and json_extract(t.target,'$.spec') is null or r.id is null or r.status not in ('queued','running')) order by t.next_delivery_at,t.updated_at limit 4", now());
  for (const task of finished) {
    if (options.stopped?.()) return;
    try {
      await deliverResearchResult(app, task, options.wake ?? wakeResult);
    } catch (e) {
      try {
        if (!(e instanceof ResearchContinuationError)) throw e;
        await deliverResearchResult(app, task, async (_app, _target, current) => {
          if (e.longTaskId) await wakeSupervisor(app, e.longTaskId, e.message, { immediate: true });
          else await wakeResult(app, { conversationId: e.conversationId }, current, e.message);
        }, e.longTaskId ? undefined : e.conversationId);
      } catch (error) {
        await run(app.db, "update web_research_tasks set delivery_error=?,next_delivery_at=? where id=?",
          (error instanceof Error ? error.message : String(error)).slice(0, 1000), new Date(Date.now() + 60_000).toISOString(), task.id);
      }
    }
  }
}

export function startResearchPolling(app: App) {
  let busy = false, stopped = false;
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try { await pollWebResearch(app, { stopped: () => stopped }); }
    catch { if (!stopped) console.warn("[omem] 深度调研轮询或交回失败，下次继续"); }
    finally { busy = false; }
  };
  const timer = setInterval(() => dbEvent(() => tick()), 5000); timer.unref();
  dbLater(() => tick());
  app.events.once("close", () => { stopped = true; clearInterval(timer); });
  return () => { stopped = true; clearInterval(timer); };
}
