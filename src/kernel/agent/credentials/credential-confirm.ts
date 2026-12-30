import { seqFind } from "../../../core/seq.ts";
import { audit } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbAfter } from "../../../core/db.ts";
import { nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { HttpError, now, untilAbort } from "../../../core/util.ts";
import { cancelAsk, conversationOfRun, createAsk, getAsk, registerAskHandler } from "../../asks/asks.ts";
import { answerOf, signalDecision } from "../commands/command-gate.ts";
import { rootRun } from "../../../loops/chat/progress-runs.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { actingAs, runSubjects, runUser } from "../../identity/run-subjects.ts";
import { addRunEvent, getRun } from "../run/runs.ts";
import { findThread } from "../session/threads.ts";
import { availableLogin, canStartLogin, startCredentialLogin } from "./credentials.ts";
import { waitUntilCredentialReady } from "./credential-wait.ts";
import { answerOperationFact, operationFactText, type DescribedOperation } from "../commands/operation-facts.ts";
import type { CredentialMethod } from "./credential-registry.ts";

const handler = "credential-confirm";
/** The escaping card text had, kept for the question the web and the cards show. */
const markupText = (s: string) => s.replace(/[&<>*_~`#:[\]()|]/g, (c) => `&#${c.codePointAt(0)};`);
const timeout = 600_000;
const options = ["这一次可以", "这次任务里都可以", "不行"].map(label => ({ label }));

registerAskHandler(handler, async (_app, ask) => { signalDecision(ask); }, (_app, ask, context, by, answer) => {
  if (by !== ask.userId) throw new HttpError(403, "只有持有人能回答");
  if (String(context.expiresAt) <= now()) throw new HttpError(409, "确认已过期");
  if (ask.kind !== "approval" && answer.choice === null) throw new HttpError(400, "请选择是否同意");
});

/**
 * Which conversation the run is in, by its title. The title is the conversation's first words, often
 * about something else than this turn's command (a member's 写个 skill, then a database check):
 * the label says it is the conversation's title, so the owner does not read it as the request.
 */
export const threadLine = (thread: { title?: string | null; key?: string | null } | null) =>
  thread ? "\n所在会话（标题）：" + (thread.title || thread.key || "网页会话") : "";

const ownerWrite = "credential-owner-write";
const ownerWriteOptions = ["用我的账号执行这一次", "不行"].map(label => ({ label }));
const ownerEffectOptions = ["只读，以后直接用我的登录", "是写操作，只这一次", "不行"].map(label => ({ label }));

registerAskHandler(ownerWrite, async (_app, ask) => { signalDecision(ask); }, (_app, ask, context, by, answer) => {
  if (by !== OWNER) throw new HttpError(403, "只有本人能批准用自己的账号执行");
  if (String(context.expiresAt) <= now()) throw new HttpError(409, "确认已过期");
  if (answer.choice === null) throw new HttpError(400, "请选择是否同意");
}, undefined, async (app, ask, context) => {
  const operation = context.operation as DescribedOperation | undefined;
  if (operation?.dynamic || operation?.effect !== "unknown" || ask.choice === null || ask.choice > 1) return;
  return answerOperationFact(app, operation, ask.choice === 0 ? "read" : "write", ask.answeredBy!, ask.id, String(context.fromRun));
});

export async function expireCredentialAsks(app: App) {
  for (const { id, h } of await all<{id: string; h: string}>(app.db, `select id, json_extract(context,'$.handler') h from asks where status='pending'
    and json_extract(context,'$.handler') in ('credential-confirm','credential-owner-write','command-install') and json_extract(context,'$.expiresAt')<=? limit 200`, now())) {
    await cancelAsk(app, id, h === "command-install" ? "安装申请已过期" : h === ownerWrite ? "本人没批准" : "持有人没同意");
  }
}

/**
 * A member's command was refused on his own login. The owner may run it once on their login and
 * classify an operation whose effect is still unknown.
 */
export async function confirmOwnerWrite(app: App, runId: string, requester: string, methodName: string, line: string, signal: AbortSignal, operation?: DescribedOperation | null) {
  const title = (await one<{ title: string }>(app.db, "select title from runs where id = ?", runId))?.title ?? "";
  const conversation = await conversationOfRun(app, runId) ?? await conversationOfRun(app, await rootRun(app, runId, { user: OWNER }) ?? null);
  const thread = conversation ? await findThread(app, conversation) : null;
  const expiresAt = new Date(Date.now() + timeout).toISOString();
  const unknown = operation?.effect === "unknown" && !operation.dynamic;
  const kind = !operation || operation.effect === "write" ? "写操作" : "命令";
  const ask = await createAsk(app, { runId: null, userId: OWNER, allowText: false, options: unknown ? ownerEffectOptions : ownerWriteOptions,
    question: [
      `${await userName(app, requester)}要执行一条${kind}，他自己的${methodName}没有权限。批准后用你的${methodName}执行这一次（记进审计）。`,
      `任务：${title}${threadLine(thread)}`, operation ? markupText(operationFactText(operation)) : "",
      `命令：\n\n\`\`\`\n${line.replaceAll("\`\`\`", "ʼʼʼ")}\n\`\`\``,
    ].filter(Boolean).join("\n\n"),
    ui: { head: { title: `用你的${methodName}替${await userName(app, requester)}执行一条${kind}？`, tag: { text: "10 分钟内有效", tone: "warning" } } },
    context: { handler: ownerWrite, askedBy: requester, fromRun: runId, expiresAt, operation } });
  const pending = answerOf(app, ask.id, Math.max(0, Date.parse(expiresAt) - Date.now()), signal);
  if (thread) void import("../session/inbox.ts").then(({ deliverToThread }) =>
    dbAfter(async () => (await getAsk(app, ask.id)).status === "pending" && deliverToThread(app, thread.id, `已请${await nameForOthers(app, OWNER)}确认用他的账号执行这一条，等他答复（10 分钟内）。`))).catch(() => {});
  const answer = await pending;
  if (!answer) await cancelAsk(app, ask.id, "本人没批准");
  // The requester reads his run's events: the owner goes by name there.
  const owner = await nameForOthers(app, OWNER);
  await addRunEvent(app, runId, "status", { text: `用${owner}的${methodName}执行命令：${answer?.answer ?? owner + " 10 分钟内没批准"}`, askId: ask.id, requester });
  return !signal.aborted && answer?.status === "answered" && (answer.choice === 0 || unknown && answer.choice === 1);
}

const contactCooldown = 24 * 60 * 60_000;
const pendingLoans = new WeakMap<App, Set<string>>();

/**
 * Asks the holder to lend their login for this task. "pending": a card for the same requester or conversation, holder and
 * resource is already waiting for them (another call asked first); false: no, or not now.
 */
export async function confirmCredential(app: App, runId: string, requester: string, holder: string, kind: string,
  resource: string, line: string, signal: AbortSignal, login?: CredentialMethod, eligible: () => boolean | Promise<boolean> = () => true,
  exact?: { argsHash: string; unverified: boolean }): Promise<boolean | "pending"> {
  const task = await one<{root: string; title: string}>(app.db, `select root,title from credential_task_runs
    where id=? and status in ('queued','running')`, runId);
  if (!task || signal.aborted || !await eligible()) return false;
  const { root, title } = task;
  const scope = [root, requester, holder, kind, resource];
  const exactKey = exact ? [exact.argsHash] : [];
  const lendingKey = JSON.stringify([...scope, ...exactKey]);
  const granted = !exact && await one(app.db, "select 1 from credential_run_grants where root=? and requester=? and holder=? and kind=? and resource=?", ...scope);
  if (granted && !login) return true;
  const pending = pendingLoans.get(app) ?? new Set<string>();
  pendingLoans.set(app, pending);
  // A grant belongs only to its task. Avoid asking the same person again across tasks, even
  // while a login link is being prepared and the first card does not exist yet.
  const conversation = await conversationOfRun(app, runId) ?? await conversationOfRun(app, await rootRun(app, runId, { user: OWNER }) ?? null);
  const contacts = [JSON.stringify(["user", requester, holder, kind, resource, ...exactKey])];
  if (conversation) contacts.push(JSON.stringify(["thread", conversation, holder, kind, resource, ...exactKey]));
  if (contacts.some(key => pending.has(key))) return "pending";
  // Taken before the first look at the database: another call of the same must find it.
  for (const key of contacts) pending.add(key);
  try {
    const since = new Date(Date.now() - contactCooldown).toISOString();
    const earlier = await seqFind(await all<{ status: string; context: string }>(app.db, `select status, context from asks
      where user_id=? and json_extract(context,'$.handler')=?
        and (status='pending' or approved=0 or choice=2 or (choice=1 and json_extract(context,'$.exactHash') is not null) or result in ('持有人没同意','请求已取消'))
        and (json_extract(context,'$.lendingKey')=? or coalesce(answered_at,created_at)>?)
      order by status='pending' desc`, holder, handler, lendingKey, since), async row => {
      const ctx = JSON.parse(row.context);
      if (!ctx.lendingKey) return false;
      const [priorRoot, from, to, type, target] = JSON.parse(ctx.lendingKey);
      return (!ctx.exactHash || ctx.exactHash === exact?.argsHash) && holder === to && kind === type && resource === target &&
        (requester === from || conversation && conversation === (ctx.chatThread ?? await conversationOfRun(app, ctx.fromRun) ?? await conversationOfRun(app, priorRoot)));
    });
    if (earlier?.status === "pending") return "pending";
    if (earlier) return false;
    const deadline = Date.now() + timeout, expiresAt = new Date(deadline).toISOString();
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeout);
    const combined = AbortSignal.any([signal, controller.signal]);
    try {
      const ready = () => availableLogin(app, holder, kind);
      const authorization = login && !await ready()
        ? await untilAbort(combined, async () => await canStartLogin(app, holder, login)
          ? startCredentialLogin(app, holder, kind, undefined, !!granted) : Promise.resolve(undefined)).catch(() => undefined)
        : undefined;
      if (combined.aborted || !await eligible() || login && !await ready() && !authorization?.url) return false;
      if (granted) return await waitUntilCredentialReady(app, holder, kind, ready, combined) && await eligible();
      const thread = conversation ? await findThread(app, conversation) : null;
      const authorizationNote = authorization?.url ? `\n还需要登录${login!.name}${authorization.code ? `（验证码 ${authorization.code}）` : ""}。登录和同意都完成后才会执行。` : "";
      // Loaded here as the channel's file was before: the question is still created after this await, as it always was.
      const channel = (await import("./channel-points.ts")).credentialConfirmChannel();
      // The source group is offered, never forced: the holder presses 进入群聊 to be added (the channel's card action).
      // With the channel's module off there is no channel: no 进入群聊 and no reminder in the group.
      const chat = !!channel?.offersChat(thread);
      const ui = { ...(authorization?.url ? { links: [{ text: "登录授权", url: authorization.url }] } : {}),
        ...(chat ? { actions: [{ text: "进入群聊", action: "credential:join" }] } : {}) };
      const ask = await createAsk(app, { runId: null, userId: holder, allowText: false,
        ...(exact ? { kind: "approval" as const, tool: "借用凭据执行本次只读查询" } : { options }),
        question: `${await nameForOthers(app, requester)}想借用你的凭据读取 ${resource}。${exact?.unverified ? "未能核实你的账号有权读取涉及的全部资源。" : ""}${exact ? "批准后仅用你的登录执行下面这一条查询。" : ""}${authorizationNote}\n任务：${title}${threadLine(thread)}\n命令：\n${line}`,
        ...(Object.keys(ui).length ? { ui } : {}),
        context: { handler, fromRun: runId, expiresAt, lendingKey, ...(exact ? { requester, exactHash: exact.argsHash } : { askedBy: requester }), ...(chat ? { chatThread: thread!.id } : {}) } });
      const answerPending = answerOf(app, ask.id, Math.max(0, deadline - Date.now()), combined);
      if (chat) void channel!.remindInGroup(app, ask, thread!, runId).catch((error: Error) =>
        dbAfter(() => addRunEvent(app, runId, "status", { text: `群内确认提醒未送达：${error.message}`, askId: ask.id })));
      if (thread) void import("../session/inbox.ts").then(({ deliverToThread }) =>
        dbAfter(async () => (await getAsk(app, ask.id)).status === "pending" && deliverToThread(app, thread.id, `已请 ${await nameForOthers(app, holder)} 确认，等对方答复。`))).catch(() => {});
      const answer = await answerPending;
      if (!answer) await cancelAsk(app, ask.id, signal.aborted ? "请求已取消" : "持有人没同意");
      const detail = { askId: ask.id, runId, requester, holder, kind, resource, choice: answer?.choice ?? null, ...(exact && { approved: answer?.approved ?? null }) };
      await audit(app, requester, "credentials.confirm", kind, detail);
      const decision = exact && answer?.status === "answered" ? (answer.approved ? "批准" : "拒绝") : answer?.answer;
      await addRunEvent(app, runId, "status", { text: `凭据确认：${await userName(app, holder)} · ${decision ?? "持有人没同意"}`, ...detail });
      if (combined.aborted || answer?.status !== "answered" || (exact ? !answer.approved : answer.choice !== 0 && answer.choice !== 1) || !await eligible()) return false;
      // A task-wide grant still applies to the next command if this one times out waiting for login.
      if (!exact && answer.choice === 1 && !(await run(app.db, `insert or replace into credential_run_grants(root,requester,holder,kind,resource)
        select ?,?,?,?,? where exists(select 1 from runs where id=? and status in ('running','queued'))`, ...scope, runId)).changes) return false;
      if (login && !await waitUntilCredentialReady(app, holder, kind, ready, combined)) {
        await addRunEvent(app, runId, "status", { text: "持有人同意了，但没有在时限内完成登录。", ...detail });
        return false;
      }
      return !combined.aborted && await eligible();
    } finally { clearTimeout(timer); }
  } finally { for (const key of contacts) pending.delete(key); }
}

// An explicit instruction from the owner applies only to this run.
export async function ownerSaid(app: App, runId: string, requester: string) {
  const run = await getRun(app, runId);
  const grant = run.output.ownerLogin as { requestedBy?: string; approvedBy?: string } | undefined;
  if (!grant) return false;
  const holder = (await hostAccount(app)).userId;
  if (requester === holder) return false;
  if (!grant.requestedBy) return true;
  const subjects = await runSubjects(app, runId);
  return subjects.beneficiaryId === requester && subjects.identityId === requester &&
    run.status === "running" && grant.requestedBy === requester && grant.approvedBy === holder &&
    await runUser(app, runId) === requester && !actingAs(runId);
}
