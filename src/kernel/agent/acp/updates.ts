import { withoutLiveEvidence } from "../../peers/live-output.ts";
import { dbTurn } from "../../../core/db.ts";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { agentRunError, unavailableSelection, type AgentEvent, type TokenCounts } from "../types.ts";
import type { PromptQueue } from "./watch.ts";

// Provider queue text shown as a normal message by some CLIs (traex included).
export const QUEUE_TEXT = /(?:排队|队列|queue[d]?|waiting (?:in )?(?:the )?queue)[^\d]{0,20}(\d+)?/i;
export const QUEUE_END_TEXT = /(?:已排到|轮到你|队列已结束|(?:no longer|out of) (?:in )?queue|开始处理你的请求)/i;

// Housekeeping lines some CLIs print as message text before the model answers.
// Also the agent's own warnings about its setup (a model its catalog has no metadata for, features under development).
// Claude Code quotes its own as a block ("> **Warning:** A hook gave no usable answer…": one of the CLI's hooks did
// not answer before a tool call; omem's permission and command checks are separate and still ran).
const AGENT_NOTICE = /^(?:Skill descriptions were shortened|Disable unused skills or plugins|Warning: (?:Model metadata for\b|Under-development features enabled|A hook gave no usable answer))/i;
/**
 * Before the model's first output in a turn (or while the session starts), any "Warning:" / "Config warning:"
 * line is the CLI starting up: settings it ignores, a plugin source it could not update, a repository it cannot reach.
 */
const STARTUP_NOTICE = /^(?:Config warning|Warning):/i;
/**
 * The notice paragraphs a message chunk starts with (a notice line, the indented lines under it, the blank lines
 * after), and the text after them: an agent may send its first real sentence in the same chunk.
 */
export function splitNotices(chunk: string, starting: boolean): { notices: string[]; rest: string } {
  const lines = chunk.split("\n");
  const notices: string[] = [];
  let i = 0;
  for (;;) {
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    const head = lines[j]?.trim().replace(/^> \*\*Warning:\*\* (?=A hook gave no usable answer)/, "Warning: ");
    if (!head || !(AGENT_NOTICE.test(head) || (starting && STARTUP_NOTICE.test(head)))) break;
    const notice = [head];
    for (j++; j < lines.length && /^\s+\S/.test(lines[j]!); j++) notice.push(lines[j]!.trim());
    notices.push(notice.join("\n"));
    i = j;
  }
  if (!notices.length) return { notices, rest: chunk };
  while (i < lines.length && !lines[i]!.trim()) i++;
  return { notices, rest: lines.slice(i).join("\n") };
}
/**
 * Codex hands a provider's error back as the turn's last message instead of failing it: "exceeded
 * retry limit, last status: 429 Too Many Requests", "unexpected status 403 Forbidden: …", "We're
 * currently experiencing high demand…". Such a turn is a failure (`codexErrorReply`).
 * So is "The 'gpt-x' model is not supported when using Codex with a ChatGPT account": the
 * logged-in account cannot use that model; another model or backend can.
 */
const CODEX_ERROR_REPLY = /^(?:exceeded retry limit, last status: (\d{3})\b|unexpected status (\d{3})\b|We[’']re currently experiencing high demand\b)/i;
const CODEX_MODEL_REFUSED = /^The '([^']+)' model is not supported when using Codex with\b/i;
export function codexErrorReply(last: string): Error | null {
  const refused = CODEX_MODEL_REFUSED.exec(last.trim());
  if (refused) return unavailableSelection(`后端不让这个账号用模型 ${refused[1]}：${last.trim().slice(0, 300)}`, refused[1], true);
  const m = CODEX_ERROR_REPLY.exec(last.trim());
  if (!m) return null;
  const status = Number(m[1] ?? m[2] ?? 503);
  // Busy or failing upstream: worth another backend. A refusal (403, 404…): not retried as busy.
  return agentRunError(`后端报错：${last.trim().slice(0, 300)}`, status === 429 || status >= 500 ? "rate-limit" : "other");
}
/**
 * The provider's safeguards stopped the turn (Claude Code: stopReason "refusal", and the turn's text is the
 * API error — "…'s safeguards flagged this message…", "This request was blocked as our automated systems
 * flagged…" — not an answer). It concerns this request on this provider, not the backend: another one
 * takes the same request, and this one stays in use for the next runs. The text is only matched where the
 * error itself begins a line of the last segment, so an answer that quotes it is still an answer.
 */
const SAFEGUARD_REFUSAL = /(?:^|\n)(?:API Error: [^\n]{0,80}safeguards flagged this message|This request was blocked as our automated systems flagged)/;
export function safeguardRefusal(name: string, stopReason: string, last: string): Error | null {
  if (stopReason !== "refusal" && !SAFEGUARD_REFUSAL.test(last)) return null;
  const why = /competing model products/i.test(last) ? "判定可能违反提供方关于开发竞品模型的条款"
    : /safeguards flagged/i.test(last) ? "提供方的安全检查拦下了这次请求" : "模型拒绝回答";
  return agentRunError(`${name} 触发了风控，拒绝回答这次请求（${why}）`, "refused");
}
export const STREAM_QUOTA_NOTICE = /^⚠\uFE0F? Individual quota reached\. Please upgrade your subscription to increase your limits\.(?: Resets in (?:\d+[dhms]\s*)+\.)?$/i;

/**
 * Queue state from a session/update, when the agent reports it: traex sends
 * `session_info_update._meta.trae.queueStatus` ({ state: queued|waiting|ready, position, message })
 * with its headless_queue_status feature on; older builds used ad-hoc queue_* update kinds.
 */
export function queueStatusOf(u: Record<string, unknown>): { queued: boolean; position?: number; message?: string } | null {
  const kind = String(u.sessionUpdate ?? "");
  const meta = (u._meta as { trae?: { queueStatus?: Record<string, unknown> } } | undefined)?.trae?.queueStatus;
  let src: Record<string, unknown> | undefined;
  let state = "";
  if (meta && typeof meta === "object") {
    src = meta;
    state = String(meta.state ?? meta.status ?? "");
  } else if (/queue/i.test(kind) || /queue/i.test(String(u.state ?? ""))) {
    if (/^(agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|plan)$/.test(kind)) return null;
    src = u;
    state = String(u.state ?? kind);
  }
  if (!src) return null;
  const pos = src.position ?? src.queue_position ?? src.queuePosition;
  const position = typeof pos === "number" && Number.isFinite(pos) ? pos : undefined;
  const message = typeof src.message === "string" && src.message.trim() ? src.message.trim() : undefined;
  const queued = /queued|wait|pending|begin|position|queue_update/i.test(state) && !/end$|ready|done|finish|start(ed)?$|running|dequeued/i.test(state);
  return { queued, position, message };
}

/** The end of what a finished tool call printed (its text content, else its raw output), at most OUTPUT_KEEP characters. */
const OUTPUT_KEEP = 3000;
const INPUT_STRING_KEEP = 2000;
/** A tool call's arguments as kept in the run log: long strings cut (any depth), an empty object dropped. */
export function keptInput(input: unknown): unknown {
  const cut = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return v.length > INPUT_STRING_KEEP ? `${v.slice(0, INPUT_STRING_KEEP)}…（共 ${v.length} 字）` : v;
    if (depth > 6 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.slice(0, 200).map((x) => cut(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x, depth + 1)]));
  };
  if (input === undefined || input === null) return undefined;
  if (typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 0) return undefined;
  return cut(input, 0);
}
export function toolOutput(content: unknown, raw: unknown, beforeClip?: (text: string) => void): string {
  const parts: string[] = [];
  for (const c of Array.isArray(content) ? content : []) {
    const inner = (c as { content?: { type?: string; text?: string } })?.content;
    if (inner?.type === "text" && inner.text) parts.push(inner.text);
  }
  let text = parts.join("\n");
  if (!text && raw != null) {
    const r = raw as { stdout?: unknown; output?: unknown; formatted_output?: unknown };
    text = typeof raw === "string" ? raw : String(r.formatted_output ?? r.output ?? r.stdout ?? "") || JSON.stringify(raw);
  }
  text = withoutLiveEvidence(text.trim());
  beforeClip?.(text);
  return text.length > OUTPUT_KEEP ? `…${text.slice(-OUTPUT_KEEP)}` : text;
}

export function watchQueueLines(stdout: Readable, touch: () => void, emit: (event: AgentEvent) => void, queue: () => PromptQueue | null) {
  // Tap raw lines: the SDK validates session/update against its schema and drops
  // non-standard kinds (traex queue_begin/queue_end), so queue state is read here.
  // This tap shares stdout with the ACP SDK, which still needs the original bytes.
  const decoder = new StringDecoder("utf8");
  let pending = "";
  stdout.on("data", (chunk: Buffer) => {
    pending += decoder.write(chunk);
    let nl: number;
    while ((nl = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      // At once: the watchdogs hear of it before the rest of the output is looked at.
      if (/queue/i.test(line)) void sniffQueue(line).catch((e) => console.warn(`[omem] 处理模型排队的消息失败：${(e as Error).message}`));
    }
    if (pending.length > 1_000_000) pending = "";
  });
  async function sniffQueue(line: string) {
    let msg: { method?: string; params?: { update?: Record<string, unknown> } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const u = msg.params?.update;
    if (msg.method !== "session/update" || !u) return;
    const q = queueStatusOf(u);
    if (!q) return;
    touch();
    emit({ type: "queue", ...q });
    if (q.queued) await queue()?.enter(q.position, q.message);
    else queue()?.exit();
  }
  return sniffQueue;
}

export function rememberCallShape(callShapes: Map<string, Partial<RequestPermissionRequest["toolCall"]>>, u: RequestPermissionRequest["toolCall"]) {
  const prev = callShapes.get(u.toolCallId) ?? {};
  const next = { ...prev, ...(u.kind ? { kind: u.kind } : {}), ...(u.title ? { title: u.title } : {}),
    ...(u.locations?.length ? { locations: u.locations } : {}), ...(u.content?.length ? { content: u.content } : {}), ...(u.rawInput != null ? { rawInput: u.rawInput } : {}) };
  if (!next.locations && !next.content && next.rawInput === undefined) return;
  callShapes.delete(u.toolCallId);
  callShapes.set(u.toolCallId, next);
  // Calls that never report an end are forgotten oldest first.
  if (callShapes.size > 200) callShapes.delete(callShapes.keys().next().value!);
}

const tokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const USAGE_FIELDS = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"] as const;
type Usage = Partial<Record<typeof USAGE_FIELDS[number], number>>;
/** The whole counts of an ACP `usage`; null without input and output. */
function usageCounts(usage: unknown): Usage | null {
  const u = usage as Partial<Record<typeof USAGE_FIELDS[number], unknown>> | null | undefined;
  if (!u || !tokenCount(u.inputTokens) || !tokenCount(u.outputTokens)) return null;
  return Object.fromEntries(USAGE_FIELDS.flatMap(f => tokenCount(u[f]) ? [[f, u[f]]] : [])) as Usage;
}

/**
 * The tokens one `session/prompt` response reports for its prompt (ACP `usage`), in omem's terms: `input` every
 * input token, `cached` the part read from cache. Adapters differ on whether `inputTokens` holds the cache: some
 * report cache reads and writes beside it (`totalTokens` = input + output + reads + writes), others inside it
 * (`totalTokens` = input + output); the total tells which. Thought tokens are added to the output only when the
 * total counts them apart. Null when the response has no usage.
 */
export function promptTokens(usage: unknown): TokenCounts | null {
  const u = usageCounts(usage);
  if (!u) return null;
  const { inputTokens = 0, outputTokens = 0, cachedReadTokens: read = 0, cachedWriteTokens: write = 0, thoughtTokens: thought = 0, totalTokens: total } = u;
  const extra = total === undefined ? 0 : total - inputTokens - outputTokens;
  const apart = read + write > 0 && (extra === read + write || extra === read + write + thought);
  const input = inputTokens + (apart ? read + write : 0);
  const output = outputTokens + (thought > 0 && total === input + outputTokens + thought ? thought : 0);
  return { input, output, ...(u.cachedReadTokens !== undefined ? { cached: read } : {}) };
}

/**
 * Reads a session's prompt responses as the tokens of each prompt, by what its adapter's `usage` counts
 * (catalog.ts promptUsage). `turn`: each response is its own prompt's. `session`: each is the total since the
 * session began, so a prompt's are what grew since the previous response; a session omem did not start
 * (`fresh` false: resumed, or taken back from a host) has no previous one for its first, which gives none.
 * A count that went back (the adapter started over) gives none and is the next one's base. Not known: none.
 */
export function promptUsageReader(kind: "turn" | "session" | undefined, fresh: boolean): (usage: unknown) => TokenCounts | null {
  if (kind === "turn") return promptTokens;
  if (kind !== "session") return () => null;
  let base: Usage | null = fresh ? Object.fromEntries(USAGE_FIELDS.map(f => [f, 0])) : null;
  return (usage) => {
    const now = usageCounts(usage);
    // A missing response breaks the baseline too. The next delta would otherwise
    // charge the new run for a prior prompt (possibly already counted by the relay).
    const before = base;
    base = now;
    if (!before || !now) return null;
    const grew: Usage = {};
    for (const f of USAGE_FIELDS) {
      const [a, b] = [now[f], before[f]];
      if (a === undefined || b === undefined) continue;
      if (a < b) return null;
      grew[f] = a - b;
    }
    return promptTokens(grew);
  };
}
