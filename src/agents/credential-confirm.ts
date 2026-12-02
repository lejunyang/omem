import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { nameForOthers, OWNER, userName } from "../core/users.ts";
import { HttpError, now } from "../core/util.ts";
import { cancelAsk, conversationOfRun, createAsk, registerAskHandler } from "./asks.ts";
import { signalDecision, waitDecision } from "./command-gate.ts";
import { rootRun } from "./progress-runs.ts";
import { addRunEvent } from "./runs.ts";
import { findThread } from "./threads.ts";

const handler = "credential-confirm";
const timeout = 600_000;
const options = ["这一次可以", "这次任务里都可以", "不行"].map(label => ({ label }));

registerAskHandler(handler, async (_app, ask) => { signalDecision(ask); }, (_app, ask, context, by, answer) => {
  if (by !== ask.userId) throw new HttpError(403, "只有持有人能回答");
  if (String(context.expiresAt) <= now()) throw new HttpError(409, "确认已过期");
  if (answer.choice === null) throw new HttpError(400, "请选择是否同意");
});

const ownerWrite = "credential-owner-write";
const ownerWriteOptions = ["用我的账号执行这一次", "不行"].map(label => ({ label }));

registerAskHandler(ownerWrite, async (_app, ask) => { signalDecision(ask); }, (_app, ask, context, by, answer) => {
  if (by !== OWNER) throw new HttpError(403, "只有本人能批准用自己的账号执行");
  if (String(context.expiresAt) <= now()) throw new HttpError(409, "确认已过期");
  if (answer.choice === null) throw new HttpError(400, "请选择是否同意");
});

export function expireCredentialAsks(app: App) {
  for (const { id, h } of all<{id: string; h: string}>(app.db, `select id, json_extract(context,'$.handler') h from asks where status='pending'
    and json_extract(context,'$.handler') in ('credential-confirm','credential-owner-write') and json_extract(context,'$.expiresAt')<=? limit 200`, now())) {
    cancelAsk(app, id, h === ownerWrite ? "本人没批准" : "持有人没同意");
  }
}

/**
 * A member's write command came back "no permission" on his own login (credential-outcome.ts): the owner
 * is asked, on a card only he can answer, whether this one call may run on his login. Every call asks
 * again; nothing is remembered. True only when the owner said yes within the time.
 */
export async function confirmOwnerWrite(app: App, runId: string, requester: string, methodName: string, line: string, signal: AbortSignal) {
  const title = one<{ title: string }>(app.db, "select title from runs where id = ?", runId)?.title ?? "";
  const conversation = conversationOfRun(app, runId) ?? conversationOfRun(app, rootRun(app, runId, { user: OWNER }) ?? null);
  const thread = conversation ? findThread(app, conversation) : null;
  const expiresAt = new Date(Date.now() + timeout).toISOString();
  const ask = createAsk(app, { runId: null, userId: OWNER, allowText: false, options: ownerWriteOptions,
    question: `${userName(app, requester)}要执行一条写操作，他自己的${methodName}没有权限。批准后用你的${methodName}执行这一次（记进审计），下次再要还会问你。\n任务：${title}${thread ? "\n来源会话：" + (thread.title || thread.key || "网页会话") : ""}\n命令：\n${line}`,
    context: { handler: ownerWrite, askedBy: requester, fromRun: runId, expiresAt } });
  const pending = waitDecision(ask.id, timeout, signal);
  if (thread) void import("./inbox.ts").then(({ deliverToThread }) =>
    deliverToThread(app, thread.id, `已请${nameForOthers(app, OWNER)}确认用他的账号执行这一条，等他答复（10 分钟内）。`)).catch(() => {});
  const answer = await pending;
  if (!answer) cancelAsk(app, ask.id, "本人没批准");
  // The requester reads his run's events: the owner goes by name there.
  const owner = nameForOthers(app, OWNER);
  addRunEvent(app, runId, "status", { text: `用${owner}的${methodName}执行写操作：${answer?.answer ?? owner + " 10 分钟内没批准"}`, askId: ask.id, requester });
  return !signal.aborted && answer?.choice === 0;
}

export async function confirmCredential(app: App, runId: string, requester: string, holder: string, kind: string,
  resource: string, line: string, signal: AbortSignal) {
  const task = one<{root: string; title: string}>(app.db, `select root,title from credential_task_runs
    where id=? and status in ('queued','running')`, runId);
  if (!task) return false;
  const { root, title } = task;
  const scope = [root, requester, holder, kind, resource];
  if (one(app.db, "select 1 from credential_run_grants where root=? and requester=? and holder=? and kind=? and resource=?", ...scope)) return true;
  const conversation = conversationOfRun(app, runId) ?? conversationOfRun(app, rootRun(app, runId, { user: OWNER }) ?? null);
  const thread = conversation ? findThread(app, conversation) : null;
  const expiresAt = new Date(Date.now() + timeout).toISOString();
  const ask = createAsk(app, { runId: null, userId: holder, allowText: false, options,
    question: `${userName(app, requester)}想借用你的凭据读取 ${resource}。\n任务：${title}${thread ? "\n来源会话：" + (thread.title || thread.key || "网页会话") : ""}\n命令：\n${line}`,
    context: { handler, askedBy: requester, fromRun: runId, expiresAt } });
  const pending = waitDecision(ask.id, timeout, signal);
  if (thread?.settings.group) void import("../channels/lark-credential-confirm.ts").then(({ remindHolderInGroup }) =>
    remindHolderInGroup(app, ask, thread, runId)).catch((error: Error) =>
    addRunEvent(app, runId, "status", { text: `群内确认提醒未送达：${error.message}`, askId: ask.id }));
  if (thread) void import("./inbox.ts").then(({ deliverToThread }) =>
    deliverToThread(app, thread.id, `已请 ${nameForOthers(app, holder)} 确认，等对方答复。`)).catch(() => {});
  const answer = await pending;
  if (!answer) cancelAsk(app, ask.id, "持有人没同意");
  addRunEvent(app, root, "status", { text: `凭据确认：${userName(app, holder)} · ${answer?.answer ?? "持有人没同意"}`, askId: ask.id, runId, requester, holder, kind, resource });
  if (signal.aborted || !answer) return false;
  if (answer.choice !== 1) return answer.choice === 0;
  return !!run(app.db, `insert or replace into credential_run_grants
    select ?,?,?,?,? where exists(select 1 from runs where id=? and status in ('running','queued'))`, ...scope, runId).changes;
}
