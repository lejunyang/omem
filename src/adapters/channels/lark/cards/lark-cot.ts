import { recalledRun } from "./recall-mark.ts";
import { currentBot } from "../bot-context.ts";
import { larkClientFor } from "../messages/lark-send.ts";
import type { App } from "../../../../core/app.ts";
import { setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import type { EventBus } from "../../../../core/event-bus.ts";
import { insertLarkSent } from "./sent-rows.ts";
import { one, run, dbTurnAtFirstQuery, dbTurn, dbEvent } from "../../../../core/db.ts";

/**
 * Native "thinking process" bubble for a turn in Feishu, via the `message_cot`
 * endpoint (AG-UI events): the collapsible bubble Feishu's own agents show —
 * reasoning paragraphs and tool calls, the in-flight one spinning until its
 * result arrives, the whole stream folded after the reply.
 *
 * Lifecycle: create once per turn → append entries (debounced, one PUT in
 * flight) → finish with RUN_FINISHED. Any failure only disables the bubble;
 * the ordinary answer card is unaffected.
 *
 * A turn nobody waits on (a wake-up re-check) is deferred: entries are kept and nothing is sent
 * until it ends. If it ends with nothing to say (stay_quiet), no bubble is ever created; a live bubble
 * whose turn ends quiet is recalled.
 */

type ToolStatus = "pending" | "running" | "done" | "failed";
type Entry =
  | { kind: "reasoning"; text: string }
  | { kind: "tool"; id: string; name: string; title: string; args?: string; status: ToolStatus; result?: string };

type State = {
  chatId: string;
  originMessageId?: string;
  inThread: boolean;
  turnId: string;
  cotId?: string;
  messageId?: string;
  entries: Entry[];
  /** toolCallIds whose START (+ARGS) has already been pushed */
  toolStarted: Set<string>;
  /** toolCallIds whose END+RESULT has already been pushed */
  toolSettled: Set<string>;
  /** Reasoning nodes: how much of each text has been pushed, and which are closed. */
  reasoningSent: Map<string, number>;
  reasoningClosed: Set<string>;
  disabled: boolean;
  pumping: boolean;
  afterPump?: () => void;
  recalling?: Promise<string | undefined>;
  queued: boolean;
  /** The bot whose app posts this bubble. */
  bot: string;
  /** The anchor came from the conversation's record, not the message just received: check its topic first. */
  locate: boolean;
  dirty: boolean;
  /** No more input is accepted once the terminal request starts. */
  closing: boolean;
  requestSeq: number;
  finish?: "done" | "error";
  settled: boolean;
  /** RUN_STARTED/REASONING_START prologue already pushed. */
  prologueSent: boolean;
  /** At least one event batch was accepted: the bubble has proven usable this turn. */
  proven: boolean;
  /** Updates timed out in a row (tolerant). */
  timeouts: number;
  /** Collect only; the bubble is created when the turn ends with something to show. */
  deferred: boolean;
  /** A rule has its own failure notification. Suppress a still unsent title until real progress arrives. */
  skipEmptyFailure?: boolean;
  /** The turn ended quiet: drop what was collected and recall a bubble already sent. */
  discard: boolean;
  /** endCot callers waiting for the bubble to be settled, recalled or given up. */
  waiters: (() => void)[];
  settleTimer?: ReturnType<typeof setTimeout>;
  settleExpired?: boolean;
  /** When the provider queue started (shown as one line, then how long it took). */
  queuedAt?: number;
  queuePos?: number;
  timers: ReturnType<typeof setTimeout>[];
  /** Reasoning nodes are numbered from here: a bubble taken over after a restart goes on past the old process's nodes. */
  base: number;
  /** Taken over after a restart and not claimed by a turn's own progress yet: run events reach it through `follow`. */
  adopted?: boolean;
  /** Sent before anything else: the reasoning node the previous process left open is closed. */
  pre?: ReturnType<typeof ev>[];
  /** The bookkeeping last written to the open record (written again only when it changes). */
  saved?: string;
};

const states = new Map<string, State>();
const TIMEOUT = 15_000;
/**
 * Max characters of one REASONING_MESSAGE_CONTENT event. Feishu rejects a long event ("content too
 * long") without saying the limit; 1000 Chinese characters stay well under 4 KB of UTF-8.
 */
const COT_CONTENT_MAX = 1000;
/** Permission failures pause bubbles only in the affected chat. */
const disabledChats = new Map<string, number>();
const DISABLE_MS = 30 * 60_000;

type Sdk = { request: (o: { method: string; url: string; data?: unknown; params?: unknown; timeout?: number }) => Promise<any> };
/** Tests replace the client (null: bubbles unavailable); otherwise each bubble uses its bot's client. */
let sdkOverride: Sdk | null | undefined;
export function setCotSdk(c: Sdk | null) {
  sdkOverride = c;
}
function sdkFor(bot: string): Sdk | null {
  if (sdkOverride !== undefined) return sdkOverride;
  try {
    const c = larkClientFor(bot);
    return typeof c?.request === "function" ? c : null;
  } catch {
    return null;
  }
}
export function cotAvailable(bot = currentBot()) {
  return !!sdkFor(bot);
}

/**
 * Whether the native bubble is actually able to render this process. It is
 * created lazily, so before the first push succeeds we treat it as "not yet
 * proven": callers should keep their own lightweight progress instead of
 * assuming it works. Once a bubble has pushed at least one event, the bubble
 * owns the process display.
 */
export function cotLiveFor(runId: string) {
  const st = states.get(runId);
  return !!st?.proven && !st.disabled && !st.settled;
}

/** A slow first request is still pending, not evidence that the bubble is unavailable. */
export function cotFailedFor(runId: string) {
  return states.get(runId)?.disabled === true;
}

// The AG-UI gateway takes content as a JSON-encoded STRING (an object is rejected
// with a misleading 41050). Sending it raw was why bubbles stayed empty.
const ev = (event_type: string, content: unknown) => ({ event_type, content: JSON.stringify(content), timestamp: Date.now() });

function iconFor(name: string): string {
  const n = name.toLowerCase();
  if (/bash|shell|command|\bexec\b|命令/.test(n)) return "bash";
  if (/write|edit|patch|apply|修改|保存/.test(n)) return "write";
  if (/read|cat|view|读取|查看/.test(n)) return "read";
  if (/grep|glob|search|fetch|scan|find_symbol|查找|搜索|检索/.test(n)) return "search";
  if (/task|todo|plan|计划/.test(n)) return "task";
  return "default";
}

/** One readable line for a tool call: strip MCP prefixes, keep command / path / subject. */
function titleFor(raw: string): string {
  const t = raw.replace(/^mcp(?:\.omem)?[.:_]/, "").replace(/\s+/g, " ").trim();
  return t.length > 80 ? t.slice(0, 80) : t;
}

function cotLog(st: Pick<State, "turnId" | "cotId" | "messageId">, action: string, details: Record<string, unknown> = {}, warning = false) {
  // Never log request/response bodies: they may contain reasoning, tool input or credentials.
  const line = `[omem] lark-cot ${JSON.stringify({ at: new Date().toISOString(), runId: st.turnId, cotId: st.cotId, messageId: st.messageId, action, ...details })}`;
  if (warning) console.warn(line);
  else console.info(line);
}

function errorInfo(error: unknown) {
  const e = error as { message?: unknown; code?: unknown; response?: { status?: unknown; data?: { code?: unknown; msg?: unknown; log_id?: unknown } } } | null;
  const data = e?.response?.data;
  const msg = String(data?.msg ?? e?.message ?? "");
  const code = data?.code ?? e?.code;
  return {
    code: typeof code === "number" || (typeof code === "string" && /^[A-Z_0-9]{1,40}$/.test(code)) ? code : undefined,
    httpStatus: typeof e?.response?.status === "number" ? e.response.status : undefined,
    logId: typeof data?.log_id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(data.log_id) ? data.log_id : undefined,
    // Classify the message instead of copying text that may echo a rejected payload.
    reason: /content too long/i.test(msg) ? "content-too-long" : /timeout|timed out/i.test(msg) ? "timeout" : /no user authority/i.test(msg) ? "no-user-authority" : /invalid|illegal/i.test(msg) ? "invalid-data" : "request-failed",
    eventIndex: /event\[(\d+)\]/i.exec(msg)?.[1],
  };
}

async function api(st: State, phase: "create" | "append" | "finish" | "complete" | "cleanup" | "recall", method: "POST" | "PUT" | "DELETE", url: string, data: unknown, params?: unknown, events: ReturnType<typeof ev>[] = []) {
  const started = Date.now();
  const requestSeq = ++st.requestSeq;
  const details = {
    phase, method, requestSeq,
    endpoint: url.replace(/\/complete\/.+$/, "/complete/:cotId"),
    eventTypes: events.map((e) => e.event_type),
    contentBytes: events.map((e) => Buffer.byteLength(e.content, "utf8")),
  };
  cotLog(st, "request", details);
  try {
    const sdk = sdkFor(st.bot);
    if (!sdk) throw new Error("message_cot 不可用");
    const r = await sdk.request({ method, url, data, params, timeout: TIMEOUT });
    if (r && typeof r.code === "number" && r.code !== 0) throw Object.assign(new Error("message_cot API error"), { response: { data: r } });
    const result = r?.data ?? r;
    if (phase === "create") {
      if (typeof result?.cot_id !== "string" || typeof result?.message_id !== "string") throw Object.assign(new Error("message_cot 未返回 id"), { code: "MISSING_IDS" });
      st.cotId = result.cot_id;
      st.messageId = result.message_id;
    }
    cotLog(st, "accepted", { ...details, elapsedMs: Date.now() - started });
    return result;
  } catch (error) {
    cotLog(st, "rejected", { ...details, elapsedMs: Date.now() - started, ...errorInfo(error) }, true);
    throw error;
  }
}

/**
 * Whether the anchor sits in a topic (or has become one's root): Feishu puts an ordinary reply to such a
 * message inside the topic even without reply_in_thread, the bubble only with it. A failed lookup
 * leaves the bubble where it was going.
 */
async function anchorInTopic(st: State) {
  try {
    const r = await sdkFor(st.bot)?.request({ method: "GET", url: `/open-apis/im/v1/messages/${encodeURIComponent(st.originMessageId!)}`, params: { user_id_type: "open_id" }, timeout: 5_000 });
    return !!(r?.data?.items?.[0] as { thread_id?: string } | undefined)?.thread_id;
  } catch {
    return false;
  }
}

async function createBubble(st: State) {
  const data: Record<string, unknown> = { receive_id: st.chatId };
  if (st.originMessageId) data.origin_message_id = st.originMessageId;
  if (st.locate && !st.inThread && st.originMessageId && (await anchorInTopic(st))) {
    st.inThread = true;
    cotLog(st, "follow-topic");
  }
  data.reply_in_thread = st.inThread;
  await api(st, "create", "POST", "/open-apis/im/v1/message_cot", data, { receive_id_type: "chat_id" });
}

function reasoningId(turnId: string, i: number) {
  return `reasoning-${turnId}-${i}`;
}
/** The reasoning node of entry `idx` (`reasoningId(turnId, 0)` is also the container all nodes and tools hang under). */
function nodeId(st: State, idx: number) {
  return reasoningId(st.turnId, st.base + idx);
}

/** AG-UI events for entries from `from` (the prologue is included on the first push). */
function eventsFor(st: State): any[] {
  const out: any[] = st.pre?.splice(0) ?? [];
  if (!st.prologueSent) {
    out.push(ev("RUN_STARTED", { threadId: st.turnId, runId: st.turnId }));
    out.push(ev("REASONING_START", { messageId: reasoningId(st.turnId, 0) }));
    // A turn that starts straight into a tool needs one reasoning node to hang the tools under.
    if (st.entries[0]?.kind === "tool") {
      out.push(ev("REASONING_MESSAGE_START", { messageId: reasoningId(st.turnId, 0), role: "reasoning" }));
      out.push(ev("REASONING_MESSAGE_CONTENT", { messageId: reasoningId(st.turnId, 0), delta: "正在处理…" }));
      out.push(ev("REASONING_MESSAGE_END", { messageId: reasoningId(st.turnId, 0) }));
    }
  }
  // Iterate every entry: new entries need START, existing ones may have just
  // transitioned to done/failed and need END + RESULT. Bookkeeping sets prevent
  // duplicate events across pumps.
  st.entries.forEach((e, idx) => {
    if (e.kind === "reasoning") {
      // Text keeps streaming into the last node: push what is new, close it once something
      // follows it (or the turn ends).
      const mid = nodeId(st, idx);
      if (st.reasoningClosed.has(mid)) return;
      const sent = st.reasoningSent.get(mid);
      if (sent === undefined) out.push(ev("REASONING_MESSAGE_START", { messageId: mid, role: "reasoning" }));
      if (e.text.length > (sent ?? 0)) {
        // Feishu rejects a single COT event whose content is too long ("event[n] content too long"):
        // split into capped deltas (it rendered an empty "thinking hidden" bubble when we did not).
        for (let from = sent ?? 0; from < e.text.length; from += COT_CONTENT_MAX)
          out.push(ev("REASONING_MESSAGE_CONTENT", { messageId: mid, delta: e.text.slice(from, from + COT_CONTENT_MAX) }));
      }
      st.reasoningSent.set(mid, e.text.length);
      if (idx < st.entries.length - 1 || st.finish) {
        out.push(ev("REASONING_MESSAGE_END", { messageId: mid }));
        st.reasoningClosed.add(mid);
      }
    } else {
      const settled = e.status === "done" || e.status === "failed";
      if (!st.toolStarted.has(e.id)) {
        out.push(ev("TOOL_CALL_START", {
          toolCallId: e.id,
          icon: iconFor(e.name),
          title: titleFor(e.title || e.name),
          toolCallName: e.name,
          parentMessageId: reasoningId(st.turnId, 0),
        }));
        // While running we stream args and deliberately do NOT send TOOL_CALL_END:
        // the end event (plus result) is what stops the spinner on the tool row.
        if (e.args) out.push(ev("TOOL_CALL_ARGS", { toolCallId: e.id, delta: e.args.slice(0, COT_CONTENT_MAX) }));
        st.toolStarted.add(e.id);
      }
      if (settled && !st.toolSettled.has(e.id)) {
        out.push(ev("TOOL_CALL_END", { toolCallId: e.id }));
        out.push(ev("TOOL_CALL_RESULT", {
          messageId: `tr-${e.id}`,
          toolCallId: e.id,
          role: "tool",
          content: JSON.stringify(e.result
            ? { type: "code", code: e.result.slice(0, COT_CONTENT_MAX) }
            : { type: "text", text: e.status === "failed" ? "失败" : "完成" }),
        }));
        st.toolSettled.add(e.id);
      }
    }
  });
  if (out.length) st.prologueSent = true;
  return out;
}

/**
 * The connection broke before Feishu answered (reset, refused, DNS): on a flaky network the request
 * mostly never got there. A bubble that already took updates sends the same batch again a couple of
 * times instead of being recalled for one dropped connection (it showed as “撤回了一条回复” mid-turn).
 */
const NETWORK = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"]);
const RETRIES = 2;
const RETRY_MS = 1_000;

async function append(st: State, events: ReturnType<typeof ev>[], phase: "append" | "finish" = "append") {
  for (let i = 0; i < events.length; i += 50) {
    const batch = events.slice(i, i + 50);
    for (let attempt = 0; ; attempt++) {
      try {
        await api(st, phase, "PUT", "/open-apis/im/v1/message_cot", { cot_id: st.cotId, message_id: st.messageId, events: batch }, undefined, batch);
        break;
      } catch (e) {
        const { code } = errorInfo(e);
        if (!st.proven || attempt >= RETRIES || typeof code !== "string" || !NETWORK.has(code)) throw e;
        cotLog(st, "retry", { phase, attempt: attempt + 1, code }, true);
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS * 3 ** attempt));
      }
    }
  }
}

function expirePendingTools(st: State) {
  let missingTools = 0;
  for (const entry of st.entries) {
    if (entry.kind === "tool" && entry.status !== "done" && entry.status !== "failed") {
      entry.status = "failed";
      entry.result = "未收到工具完成事件";
      missingTools++;
    }
  }
  return missingTools;
}

/**
 * Feishu sometimes answers an update after the timeout (p99 about 5 s, a few past 15 s): the batch
 * was most likely applied, and resending would duplicate it. A bubble that already took updates
 * goes on; only a third timeout in a row gives it up (recalled, the fallback card takes over).
 */
async function tolerant(st: State, request: Promise<unknown>) {
  try {
    await request;
    st.timeouts = 0;
  } catch (e) {
    if (!st.proven || errorInfo(e).reason !== "timeout" || ++st.timeouts >= 3) throw e;
    cotLog(st, "timeout-assumed-applied", { timeouts: st.timeouts }, true);
  }
}

async function pump(app: App, runId: string, st: State) {
  if (st.pumping || st.disabled || st.settled || st.recalling) return;
  st.pumping = true;
  try {
    if (st.discard) {
      // Feishu keeps showing a recalled bubble that was never finished as still working (seen
      // 2026-12-03): end it first, so what stays visible, if anything, is a finished one.
      if (st.messageId && st.cotId) {
        try { await api(st, "complete", "POST", `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(st.cotId)}`, {}, { message_id: st.messageId, reason: "error" }); } catch {}
      }
      if (st.messageId) await api(st, "recall", "DELETE", `/open-apis/im/v1/messages/${encodeURIComponent(st.messageId)}`, undefined);
      st.settled = true;
      cotLog(st, "discarded", { sent: !!st.messageId });
      return;
    }
    if (!st.cotId) {
      await createBubble(st);
      await rememberOpen(app, runId, st);
      if (st.messageId && app.db) {
        try { await insertLarkSent(app, { messageId: st.messageId, chatId: st.chatId, runId, bot: st.bot, purpose: "progress" }); }
        catch (e) { console.warn(`[omem] 记录飞书思考气泡失败：${(e as Error).message}`); }
      }
      if (st.recalling) return;
    }
    // Input can change during any awaited batch. Drain it before deciding whether to finish.
    do {
      st.dirty = false;
      if (st.settleExpired) {
        const missingTools = expirePendingTools(st);
        if (missingTools) cotLog(st, "settle-timeout", { missingTools }, true);
      }
      const evs = eventsFor(st);
      if (evs.length) {
        await tolerant(st, append(st, evs));
        if (st.recalling) return;
        st.proven = true;
        await rememberOpen(app, runId, st);
      }
    } while (st.dirty && st.finish && !st.discard);
    const allSettled = st.entries.every((e, i) => e.kind === "reasoning" ? st.reasoningClosed.has(nodeId(st, i)) : st.toolSettled.has(e.id));
    if (st.finish && allSettled && !st.discard) {
      st.closing = true;
      const tail = [ev("REASONING_END", { messageId: reasoningId(st.turnId, 0) })];
      if (st.finish === "done") tail.push(ev("RUN_FINISHED", { threadId: st.turnId, runId: st.turnId, status: "done" }));
      await tolerant(st, append(st, tail, "finish"));
      st.proven = true;
      if (st.finish === "error") await api(st, "complete", "POST", `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(st.cotId!)}`, {}, { message_id: st.messageId!, reason: "error" });
      st.settled = true;
      cotLog(st, "settled", { outcome: st.finish });
    }
  } catch (e) {
    if (st.recalling) return; // The recall already owns finishing/deleting this bubble.
    st.disabled = true;
    const error = errorInfo(e);
    // Delivery failure is not task failure. Recall the broken presentation instead of marking
    // a still-running task as "failed" in Feishu. Never retry ambiguous event uploads.
    try {
      await setRunOutput(app, runId, { thinkingDelivery: { status: "failed", ...error, at: new Date().toISOString() } });
    } catch { /* Recording a presentation failure must not interrupt the run. */ }
    if (st.messageId) {
      try { await api(st, "cleanup", "DELETE", `/open-apis/im/v1/messages/${encodeURIComponent(st.messageId)}`, undefined); } catch {}
    }
    // Permissions can differ between chats. A timeout or malformed event says nothing about
    // whether the next turn can create a bubble, and must not disable unrelated turns.
    const cooldownMs = error.reason === "no-user-authority" || error.code === 99991672 ? DISABLE_MS : 0;
    if (cooldownMs) disabledChats.set(st.chatId, Date.now() + cooldownMs);
    cotLog(st, "disabled", { ...error, cooldownMs }, true);
  } finally {
    st.pumping = false;
    st.afterPump?.();
    st.afterPump = undefined;
    if ((st.settled || st.disabled) && st.cotId) await forgetOpen(app, runId);
    if (st.settled || st.disabled) release(runId, st);
    else if (st.dirty) schedule(app, runId, st);
  }
}

/**
 * Bubbles sent and not yet ended, kept in the database: a restart loses the turn's state, and a
 * bubble nobody finishes spins as “working” in the chat for good. The next start ends them.
 */
const OPEN_KEY = "lark_cot_open";
/**
 * `next`, `tools`, `node`: what a later process needs to go on in the same bubble: the next free reasoning node
 * number, the tool rows still spinning, the reasoning node still open.
 */
type OpenBubble = { cotId: string; messageId: string; bot: string; chatId: string; next?: number; tools?: string[]; node?: string };
async function openBubbles(app: App): Promise<Record<string, OpenBubble>> {
  try { return JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", OPEN_KEY))?.value ?? "{}"); } catch { return {}; }
}
async function saveOpen(app: App, list: Record<string, OpenBubble>) {
  try {
    if (Object.keys(list).length) await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", OPEN_KEY, JSON.stringify(list));
    else await run(app.db, "delete from kv where key = ?", OPEN_KEY);
  } catch { /* The record only helps a later start; it must not break the bubble. */ }
}
async function rememberOpen(app: App, runId: string, st: State) {
  if (!st.cotId || !st.messageId || st.settled || st.closing) return;
  const open = st.entries.findIndex((e, i) => e.kind === "reasoning" && st.reasoningSent.has(nodeId(st, i)) && !st.reasoningClosed.has(nodeId(st, i)));
  const rec: OpenBubble = {
    cotId: st.cotId, messageId: st.messageId, bot: st.bot, chatId: st.chatId, next: st.base + st.entries.length,
    tools: [...st.toolStarted].filter((id) => !st.toolSettled.has(id)), ...(open >= 0 ? { node: nodeId(st, open) } : {}),
  };
  const text = JSON.stringify(rec);
  if (text === st.saved) return;
  st.saved = text;
  await saveOpen(app, { ...await openBubbles(app), [runId]: rec });
}
async function forgetOpen(app: App, runId: string) {
  const list = await openBubbles(app);
  if (!(runId in list)) return;
  delete list[runId];
  await saveOpen(app, list);
}

function newState(fields: Pick<State, "bot" | "chatId" | "turnId"> & Partial<State>): State {
  return { inThread: false, locate: false, entries: [], toolStarted: new Set(), toolSettled: new Set(), reasoningSent: new Map(), reasoningClosed: new Set(), disabled: false, pumping: false, queued: false, dirty: false, closing: false, requestSeq: 0, settled: false, prologueSent: false, proven: false, timeouts: 0, deferred: false, discard: false, waiters: [], timers: [], base: 0, ...fields };
}

async function runState(app: App, runId: string): Promise<{ status: string; quiet: boolean } | null> {
  try {
    const r = await one<{ status: string; quiet: number | null; output: string | null }>(app.db, "select status, quiet, output from runs where id = ?", runId);
    if (!r) return null;
    let quiet = !!r.quiet;
    try { quiet ||= (JSON.parse(r.output || "{}") as { quiet?: unknown }).quiet === true; } catch {}
    return { status: r.status, quiet };
  } catch {
    return null;
  }
}

/**
 * Go on in a bubble the previous process left open: its run survived the restart (an agent host kept the turn,
 * or the run was queued again), and closing the bubble showed “任务失败” on a task still at work (seen 2026-12-13).
 * Tool rows still spinning get their result when it comes; new reasoning nodes are numbered past the old ones.
 */
function adopt(app: App, runId: string, b: OpenBubble, goesOn: boolean): State {
  const tools = b.tools ?? [];
  const st = newState({
    bot: b.bot, chatId: b.chatId, turnId: runId, cotId: b.cotId, messageId: b.messageId, base: b.next ?? 1000, prologueSent: true, proven: true, adopted: true,
    entries: [
      ...tools.map((id): Entry => ({ kind: "tool", id, name: id, title: id, status: "running" })),
      ...(goesOn ? [{ kind: "reasoning", text: "（omem 重启了，接着处理）\n\n" } as Entry] : []),
    ],
    toolStarted: new Set(tools), pre: b.node ? [ev("REASONING_MESSAGE_END", { messageId: b.node })] : [],
  });
  states.set(runId, st);
  cotLog(st, "adopted", { goesOn, tools: tools.length });
  follow(app);
  return st;
}

/** Run events for bubbles taken over after a restart that no turn's own progress has claimed. */
const followed = new WeakSet<object>();
function follow(app: App) {
  const events = (app as { events?: EventBus }).events;
  if (!events || followed.has(events)) return;
  followed.add(events);
  events.on("event", (e: { type: string; runId?: string; status?: string; event?: { type: string; data: unknown } }) => dbTurnAtFirstQuery(async () => {
    if (!e.runId || !states.get(e.runId)?.adopted) return;
    if (e.type === "run-event" && e.event) cotEvent(app, e.runId, e.event);
    else if (e.type === "run" && (e.status === "done" || e.status === "failed" || e.status === "cancelled")) finishCot(app, e.runId, e.status === "done", e.status === "done" && !!(await runState(app, e.runId))?.quiet);
  }));
}

/**
 * At start: the bubbles a previous process left open. A run still queued or running goes on in its bubble; one
 * that ended meanwhile gets its bubble finished the way it ended; one that cannot be found is ended as interrupted.
 */
export async function closeStaleBubbles(app: App) {
  for (const [runId, b] of Object.entries(await openBubbles(app))) {
    if (states.has(runId)) continue;
    if (await markedForRecall(app, runId, b.bot, b.chatId)) {
      await recallCot(app, runId, b.bot, b.chatId);
      continue;
    }
    const r = await runState(app, runId);
    if (r && (r.status === "queued" || r.status === "running")) {
      schedule(app, runId, adopt(app, runId, b, true), 0);
      continue;
    }
    if (r) {
      const st = adopt(app, runId, b, false);
      // Nothing more will come for the old tool rows.
      st.settleExpired = true;
      finishCot(app, runId, r.status === "done", r.status === "done" && r.quiet);
      continue;
    }
    const st = newState({ turnId: runId, cotId: b.cotId, messageId: b.messageId, bot: b.bot, chatId: b.chatId });
    try {
      await api(st, "complete", "POST", `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(b.cotId)}`, {}, { message_id: b.messageId, reason: "error" });
      cotLog(st, "closed-stale");
    } catch { /* Gone or not ours any more: nothing else to do with it. */ }
    await forgetOpen(app, runId);
  }
}

function release(runId: string, st: State) {
  for (const timer of st.timers) clearTimeout(timer);
  st.timers = [];
  for (const w of st.waiters.splice(0)) w();
  const t = setTimeout(() => states.delete(runId), 60_000);
  t.unref();
  st.timers.push(t);
}

function schedule(app: App, runId: string, st: State, delay = 700) {
  if (st.disabled || st.settled || st.closing || st.recalling) return;
  st.dirty = true;
  if (st.pumping || st.queued || (st.deferred && !st.finish && !st.discard)) return;
  st.queued = true;
  const t = setTimeout(() => { st.queued = false; dbEvent(() => pump(app, runId, st)); }, delay);
  t.unref();
  st.timers.push(t);
}

/** Begin the bubble for a turn, anchored to the message that started it (so it lands in the topic). */
/** `title`: a first line saying whose process this is (an agent's round in a work topic). */
/** `defer`: nobody waits on this turn; show its process only if it ends with something to say. */
/** `locate`: the anchor may since sit in a topic (a progress card opened one under it): follow it there. */
export async function startCot(app: App, runId: string, at: { chatId: string; originMessageId?: string; inThread?: boolean; title?: string; defer?: boolean; skipEmptyFailure?: boolean; bot?: string; locate?: boolean }) {
  // The bubble belongs to the bot of the conversation it shows (lark.bots), the current one by default.
  const bot = at.bot ?? currentBot();
  // A bubble taken over after a restart: the turn's own progress claims it and routes its events from now on.
  if (await recalledRun(app, runId)) return false;
  const held = states.get(runId);
  if (held?.adopted && !held.settled && !held.disabled) {
    held.adopted = false;
    return true;
  }
  if (!sdkFor(bot) || states.has(runId)) return false;
  const left = (await openBubbles(app))[runId];
  if (states.has(runId)) return false;
  if (left) {
    const st = adopt(app, runId, left, true);
    st.adopted = false;
    schedule(app, runId, st, 300);
    return true;
  }
  const disabledUntil = disabledChats.get(at.chatId) ?? 0;
  if (Date.now() < disabledUntil) {
    cotLog({ turnId: runId }, "skipped", { reason: "cooldown", remainingMs: disabledUntil - Date.now() });
    return false;
  }
  disabledChats.delete(at.chatId);
  const st = newState({ bot, locate: !!at.locate, chatId: at.chatId, originMessageId: at.originMessageId, inThread: !!at.inThread, turnId: runId, entries: at.title ? [{ kind: "reasoning", text: `${at.title}\n\n` }] : [], deferred: !!at.defer, skipEmptyFailure: at.skipEmptyFailure });
  states.set(runId, st);
  schedule(app, runId, st, 300);
  return true;
}

/** Whether a bubble was started for this run (events for it are worth routing). */
export function hasCot(runId: string) {
  return states.has(runId);
}

export function cotEvent(app: App, runId: string, e: { type: string; data: any }) {
  const st = states.get(runId);
  if (!st || st.disabled || st.settled || st.closing) return;
  const { type, data } = e;
  if (type === "thought-delta" || type === "text-delta") {
    if (data?.text) st.skipEmptyFailure = false;
    const kind = "reasoning" as const;
    const last = st.entries.at(-1);
    if (last && last.kind === kind && !st.reasoningClosed.has(nodeId(st, st.entries.length - 1))) last.text += String(data?.text ?? "");
    else st.entries.push({ kind, text: String(data?.text ?? "") });
    schedule(app, runId, st);
  } else if (type === "queue") {
    // Provider queue: text already pushed cannot be rewritten, so the bubble gets one line when
    // the wait starts, the position as it moves, and how long it took when the model starts.
    const add = (text: string) => {
      st.skipEmptyFailure = false;
      const last = st.entries.at(-1);
      if (last && last.kind === "reasoning" && !st.reasoningClosed.has(nodeId(st, st.entries.length - 1))) last.text += text;
      else st.entries.push({ kind: "reasoning", text });
    };
    const pos = typeof data?.position === "number" ? data.position : undefined;
    if (data?.queued) {
      if (st.queuedAt === undefined) {
        st.queuedAt = Date.now();
        st.queuePos = pos;
        add(`模型排队中${pos ? `，前方约 ${pos} 位` : ""}…`);
      } else if (pos !== undefined && pos !== st.queuePos) {
        st.queuePos = pos;
        add(` ${pos} 位…`);
      } else return;
    } else if (st.queuedAt !== undefined) {
      add(`\n排队结束（约 ${Math.max(1, Math.round((Date.now() - st.queuedAt) / 1000))} 秒），开始处理。\n\n`);
      st.queuedAt = undefined;
      st.queuePos = undefined;
    } else return;
    schedule(app, runId, st);
  } else if (type === "tool" && data?.id) {
    st.skipEmptyFailure = false;
    const id = String(data.id);
    let t = st.entries.find((x): x is Extract<Entry, { kind: "tool" }> => x.kind === "tool" && x.id === id);
    if (!t) {
      t = { kind: "tool", id, name: String(data.kind ?? data.name ?? data.title ?? id), title: String(data.title ?? id), status: "pending" };
      st.entries.push(t);
    }
    t.name = String(data.kind ?? data.name ?? t.name);
    t.title = String(data.title ?? t.title);
    // run events carry tool input as `input` (object/string); show a compact preview.
    if (data.input !== undefined) {
      const raw = typeof data.input === "string" ? data.input : JSON.stringify(data.input);
      t.args = raw.slice(0, 2000);
    } else if (typeof data.args === "string") {
      t.args = data.args.slice(0, 2000);
    }
    if (data.status === "completed" || data.status === "done") t.status = "done";
    else if (data.status === "failed") t.status = "failed";
    else if (data.status) t.status = "running";
    schedule(app, runId, st);
  }
}

/** `quiet`: the turn had nothing to say (stay_quiet): its bubble is never shown, or is recalled. */
export function finishCot(app: App, runId: string, ok: boolean, quiet = false) {
  const st = states.get(runId);
  if (!st || st.disabled || st.settled || st.closing || st.discard) return;
  if ((quiet && ok) || (!ok && st.skipEmptyFailure && !st.cotId && !st.pumping)) {
    st.discard = true;
    if (!st.cotId && !st.pumping) {
      st.settled = true;
      cotLog(st, "discarded", { sent: false });
      release(runId, st);
    } else schedule(app, runId, st, 0);
    return;
  }
  // A repeated finish must neither extend the deadline nor turn an error into success.
  st.finish = st.finish === "error" || !ok ? "error" : "done";
  if (!st.settleTimer) {
    cotLog(st, "finish-requested", { outcome: st.finish });
    const t = setTimeout(() => {
      if (st.disabled || st.settled || st.closing) return;
      st.settleExpired = true;
      const missingTools = expirePendingTools(st);
      cotLog(st, "settle-timeout", { missingTools }, true);
      schedule(app, runId, st, 0);
    }, 30_000);
    t.unref();
    st.settleTimer = t;
    st.timers.push(t);
  }
  schedule(app, runId, st, 200);
}

/**
 * End a turn's bubble and wait (bounded) until it is settled or recalled, so a reply delivered
 * next lands after the process it came from. A no-op without a bubble.
 */
export async function endCot(app: App, runId: string, opts: { ok: boolean; quiet?: boolean }, waitMs = 20_000) {
  const st = states.get(runId);
  if (!st) return;
  const done = new Promise<void>((resolve) => {
    if (st.settled || st.disabled) return resolve();
    st.waiters.push(resolve);
    const t = setTimeout(resolve, waitMs);
    t.unref();
  });
  finishCot(app, runId, opts.ok, opts.quiet);
  await done;
}

async function markedForRecall(app: App, runId: string, bot: string, chatId: string) {
  const mark = await recalledRun(app, runId);
  return mark?.bot === bot && mark.chatId === chatId;
}

export async function activeCotMessage(app: App, runId: string, bot: string, chatId: string) {
  const st = states.get(runId) ?? (await openBubbles(app))[runId];
  if (st?.bot === bot && st.chatId === chatId) return st.messageId;
}

/** Finish a spinning bubble before deleting it; an in-flight create may still return its ID. */
export async function recallCot(app: App, runId: string, bot: string, chatId: string): Promise<string | undefined> {
  let st = states.get(runId);
  if (!st) {
    const b = (await openBubbles(app))[runId];
    if (!b || b.bot !== bot || b.chatId !== chatId) return;
    st = states.get(runId) ?? adopt(app, runId, b, false);
  }
  if (st.bot !== bot || st.chatId !== chatId) return;
  const bubble = st;
  bubble.recalling ??= dbTurn(async () => {
    if (bubble.pumping) await new Promise<void>((resolve) => { bubble.afterPump = resolve; });
    const id = bubble.messageId;
    try {
      if (!id || bubble.disabled) return;
      if (bubble.cotId && !bubble.settled) {
        try { await api(bubble, "complete", "POST", `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(bubble.cotId)}`, {}, { message_id: id, reason: "error" }); } catch {}
      }
      await api(bubble, "recall", "DELETE", `/open-apis/im/v1/messages/${encodeURIComponent(id)}`, undefined);
      return id;
    } catch { /* api logged the failure; the ordinary recall path can retry. */ }
    finally {
      bubble.settled = true;
      await forgetOpen(app, runId);
      release(runId, bubble);
    }
  });
  return bubble.recalling;
}
