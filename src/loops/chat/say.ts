import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import type { AcpHandle } from "../../kernel/agent/acp/acp.ts";
import { addRunEvent, setRunOutput, stopRequested } from "../../kernel/agent/run/runs.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";

// Warn before the five-minute wait common in long turns; checks after that can be less frequent.
export const SAY_FIRST_MS = 4 * 60_000;
export const SAY_AGAIN_MS = 10 * 60_000;
// Leave room for questions and milestones without a stream of near-duplicate updates.
const SAY_LIMIT = 8;
const SAY_INTERVAL_MS = 20_000;

type SayState = { said?: { count: number; lastAt: string }; sayNudgedAt?: string };

export function sayAllowed(ctx: Pick<ToolContext, "tools" | "shadow" | "view" | "larkDraft">) {
  return !ctx.shadow && !ctx.view && !ctx.larkDraft && ctx.tools?.has("say") !== false;
}

export async function runningSayTurn(app: App, runId: string) {
  if (stopRequested(runId)) return null;
  const row = await one<{ input: string; output: string; started_at: string | null }>(app.db,
    "select input, output, started_at from runs where id = ? and kind = 'ask' and status = 'running'", runId);
  if (!row) return null;
  const input = JSON.parse(row.input) as { conversationId?: string; messageIds?: string[]; messageId?: string; denyTools?: string[] };
  const output = JSON.parse(row.output ?? "{}") as SayState & { personalTurn?: boolean; replacedBy?: string; steered?: string[] };
  if (!input.conversationId || output.personalTurn !== true || output.replacedBy || input.denyTools?.includes("say")) return null;
  return { conversationId: input.conversationId, messageIds: [...(input.messageIds ?? (input.messageId ? [input.messageId] : [])), ...(output.steered ?? [])], startedAt: row.started_at, output };
}

export async function say(ctx: ToolContext, text: string) {
  // Load the channel path before checking the quota, so parallel calls can't both take the slot.
  const { deliverToThread } = await import("../../kernel/agent/session/inbox.ts");
  const { app, runId } = ctx;
  const turn = runId && sayAllowed(ctx) ? await runningSayTurn(app, runId) : null;
  if (!runId || !turn) return "这一轮不能发中途消息，直接把结论写进最后的回答。";
  const { conversationId, messageIds, output: { said } } = turn;
  const thread = await findThread(app, conversationId);
  if (!thread) return "这个会话已不存在，不能发中途消息。";
  const at = Date.now();
  if (said && said.count >= SAY_LIMIT) return `这一轮已发满 ${SAY_LIMIT} 条中途消息，请把剩下的内容写进最后的回答。`;
  if (said && at - Date.parse(said.lastAt) < SAY_INTERVAL_MS) return `两条中途消息至少间隔 ${SAY_INTERVAL_MS / 1000} 秒，先继续手上的工作。`;
  const questions = await all<{ id: string; meta: string }>(app.db, `select id, meta from messages
    where id in (select value from json_each(?)) and conversation_id = ? and role = 'user' and json_extract(meta, '$.wake') is null
    order by created_at, rowid`, JSON.stringify(messageIds), conversationId);
  if (!questions.length) return "找不到这一轮的提问，不能发中途消息。";
  const last = JSON.parse(questions.at(-1)!.meta) as { externalId?: string; larkInThread?: boolean };
  await setRunOutput(app, runId, { said: { count: (said?.count ?? 0) + 1, lastAt: new Date(at).toISOString() } });
  const sent = await deliverToThread(app, conversationId, text, {
    interim: true, runId, replyTo: questions.map((m) => m.id),
    ...(typeof last.externalId === "string" ? { larkReplyTo: last.externalId, larkInThread: last.larkInThread === true } : {}),
  });
  await addRunEvent(app, runId, "status", { text: `中途回复：${text.slice(0, 80)}` });
  // The web conversation shows it at once, above the turn that is still running.
  await app.emit({ type: "conversation", conversationId });
  return sent || thread.channel === "web" ? "已发中途消息，继续当前工作。" : "中途消息已留在会话记录里，未能发到渠道。继续当前工作。";
}

/** When to remind, based only on this run's clock and its last update or reminder. */
export function sayNudgeDue(startedAt: string | null, output: SayState, at: number) {
  if (!startedAt) return false;
  const started = Date.parse(startedAt);
  const recent = [output.said?.lastAt, output.sayNudgedAt].flatMap(t => t ? [Date.parse(t)] : []);
  return recent.length ? at - Math.max(started, ...recent) >= SAY_AGAIN_MS : at - started >= SAY_FIRST_MS;
}

// The backend can call an omem tool before it acknowledges steering. While steering is in flight,
// leave the same reminder out of tool results; only an acknowledged injection advances the clock.
const injecting = new WeakMap<App, Set<string>>();

async function dueNudge(app: App, runId: string, at: number) {
  if (injecting.get(app)?.has(runId)) return null;
  const turn = await runningSayTurn(app, runId);
  if (!turn || !sayNudgeDue(turn.startedAt, turn.output, at)) return null;
  const minutes = Math.floor((at - Date.parse(turn.startedAt!)) / 60_000);
  return `\n\n---\n【宿主提醒，不是本人说的】这一轮已经进行了 ${minutes} 分钟，本人还在等。有了阶段结论或卡住的地方，用 say 记一两句已经确定了什么、还差什么（不写正在做的动作，没有新结论可以不说）；后面的活能拆成几块互不依赖的调查或核对时，用 dispatch_work 分头做。不用因此停下或收尾。`;
}

export async function takeSayNudge(app: App, runId: string) {
  const at = Date.now();
  const text = await dueNudge(app, runId, at);
  if (text) await setRunOutput(app, runId, { sayNudgedAt: new Date(at).toISOString() });
  return text ?? "";
}

export async function injectSayNudge(app: App, runId: string, deliver: AcpHandle["steer"]) {
  const text = await dueNudge(app, runId, Date.now());
  if (!text) return false;
  let pending = injecting.get(app);
  if (!pending) injecting.set(app, pending = new Set());
  pending.add(runId);
  try {
    if (await deliver(text.trimStart()) !== "injected") return false;
    await setRunOutput(app, runId, { sayNudgedAt: new Date().toISOString() });
    return true;
  } finally {
    pending.delete(runId);
  }
}
