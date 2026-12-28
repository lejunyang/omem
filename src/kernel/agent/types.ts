import { backendLabel, modelLabel } from "./ai/model-names.ts";
import type { AgentProfile } from "../../core/config.ts";
import type { Execution } from "./execution.ts";
import type { BackendCapabilities } from "./backends/capabilities.ts";

export type AgentEvent =
  // How full the context window is (ACP usage_update).
  | { type: "usage"; used: number; size: number }
  // Tokens one backend turn spent, as it reports them; the recorder adds them into the run's total (runs/run-tokens.ts).
  | TokenEvent
  // What a turn sent: how the standing instructions went (system prompt, the head of the first
  // message, or not at all into a resumed session), their size by part, and the message's size.
  | { type: "prompt"; scene?: string[]; systemSent: boolean; omemAccess?: BackendCapabilities["omemAccess"]; localTools?: boolean; via: "system" | "message" | "resumed" | "none"; instructions: number; message: number; parts?: InstructionParts; /** The texts themselves, for the prompt log: the recorder replaces them with `kept` hashes (prompt-log.ts). */ texts?: { system?: string; message: string } }
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | { type: "tool"; id: string; title: string; kind?: string; status?: string; input?: unknown; /** Duration, on the completed/failed event. */ ms?: number; /** What a command printed (the end of it), on the completed/failed event, so a later round can read it. */ output?: string }
  | { type: "plan"; entries: { content: string; status: string }[] }
  // `choice`: how the AI was chosen before the run (choose-ai.ts ChoiceRecord); `failover`: why it moved to another AI (runner.ts);
  // `keyWait`: time in the API key's minute queue; `compact`: the session's context was compacted (acp/compaction.ts).
  | { type: "status"; text: string; choice?: Record<string, unknown>; failover?: Record<string, unknown>; keyWait?: KeyWait; compact?: { times: number; used?: number } }
  // The agent session this turn runs in (known before the turn ends).
  | { type: "session"; sessionId: string; resumed: boolean }
  // Provider-side queue (traex session_info_update._meta.trae.queueStatus, or queue text).
  | { type: "queue"; queued: boolean; position?: number; message?: string }
  // The account's plan limit as the agent reports it during a turn (agents/quota.ts takes it out of the stream).
  | { type: "rate-limit"; window: string; usedPercent?: number; resetsAt?: string };

/** Time one request spent in its API key's minute queue. `open`: still there, `ms` so far; the line that closes it carries the whole wait. */
export type KeyWait = { ms: number; open?: true };
/** `input` counts every input token, cache reads and writes included; `cached` is the part read from cache. */
export type TokenCounts = { input: number; output: number; cached?: number };
export type TokenEvent = { type: "tokens"; source?: "relay" | "rollout" } & TokenCounts;

export type McpAccess = {
  /** Streamable-HTTP endpoint for agents that support it. */
  url: string;
  /** API base for the stdio bridge. */
  baseUrl: string;
  token: string;
  stdio: { command: string; args: string[] };
  /** Search path for the backend itself, before adding the repository's toolchain to its shell. */
  backendPath?: string;
  /** For the agent process: the token and an `omem` on PATH, so `omem tool` in its shell acts for this run. */
  env?: Record<string, string>;
  /**
   * The server's name in the session, when not "omem": an agent whose concurrent sessions share one
   * background service may reuse a server by name, and the second run would then call with the first
   * run's token.
   */
  name?: string;
};

/** Internal host callbacks: the backend reports ownership before exposing a new session. */
export type SessionCleanup = {
  created(sessionId: string, retain?: boolean): unknown;
  discard(sessionId: string, operation?: () => Promise<void>): Promise<void>;
  /** Archive disposable backend helpers after a turn, even when its parent is kept. */
  children?(sessionId: string): Promise<void>;
  /** Live handles can serve later runs without reopening or changing their ledger record. */
  active?(sessionId: string, active: boolean): void;
};

export type AgentRequest = {
  ownSandbox?: import("./sandbox/own-sandbox.ts").OwnSandbox;
  cloudGit?: "read" | "write";
  cloudChannel?: { url: string; headers?: Record<string, string> };
  app?: import("../../core/app.ts").App;
  workspace?: import("./sandbox/sandbox.ts").WorkspaceMounts;
  cwd: string;
  /** Run owning this turn, for cleanup that may outlive the process. */
  runId?: string | null;
  userId?: string;
  guest?: boolean;
  cleanup?: SessionCleanup;
  /** This turn's text. */
  prompt: string;
  freshPrompt?: string;
  /**
   * Standing instructions (shared rules, role, environment, learned context). The agent's system
   * prompt when it takes one (ACP `systemPrompt`); otherwise the head of a new session's first
   * message. Never repeated into a resumed session.
   */
  system?: string;
  /** What `system` is made of, reported with the turn (characters; lessons also as a count). */
  capabilities?: BackendCapabilities;
  contextChars?: number;
  scene?: string[];
  parts?: InstructionParts;
  mcp?: McpAccess;
  /** Allow edit/delete/move tool kinds (coding in a worktree). */
  allowWrites?: boolean;
  /** Selected during preparation, separate from omem's write permission. */
  doubaoPermission?: "always_allow" | "ask_risky";
  /** Preferred session modes in order, e.g. ["read-only"] or ["acceptEdits", "auto"]. */
  modes?: string[];
  /**
   * The owner turned off the agent's own sandbox and approvals for this run (a rule's or profile's
   * "完全访问"): its full-access mode when it has one (codex agent-full-access, Claude bypassPermissions).
   * omem's own tools are still checked on every call.
   */
  fullAccess?: boolean;
  /** This run matched the per-backend full-access setting. */
  backendFull?: boolean;
  /** Host decision on ACP mutation requests, independent of the selected backend mode. */
  acpWritable?: boolean;
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Only connect and report the agent's models/modes, no prompt. */
  probe?: boolean;
  /** Selection to display with the backend that actually starts. */
  selection?: Execution;
  codeReview?: boolean;
  /** Only automatic reviews with an eligible next candidate may skip a catalog wait. */
  reviewFallback?: boolean;
  /**
   * What the run must start on instead of the backend's defaults. `effort: "near"` is a level that came with the
   * settings (a member's order, a role's shared backend) and nobody named: waited for like a named one, but a level
   * the model lacks becomes the nearest it has, and a backend without the setting goes on at its default.
   */
  strictSelection?: { model?: boolean; effort?: boolean | "near"; excludedModels?: readonly string[] };
  /** Extra MCP servers from an agent spec (stdio command or HTTP url). */
  extraMcp?: Record<string, { command: string; args: string[]; env: Record<string, string> } | { url: string; headers: Record<string, string> }>;
  /** CLI transports: keep the agent's own session on disk and/or continue one. */
  persistSession?: boolean;
  resumeSessionId?: string;
  /** The caller rebuilds the full first turn if the backend cannot resume. */
  callerRebuildsOnResumeFailure?: boolean;
  /** Provider queue budget (ms); 0/undefined = unlimited while queued. */
  queueTimeoutMs?: number;
  /** How the agent's requests wait in an API key's minute queue in omem's relay (an answer goes first and waits briefly); unset: background work. */
  relay?: import("./ai/ai-relay-addr.ts").RelayOptions;
  /**
   * Which of the run's roles or checks this turn is, so an ACP turn may live on through a restart of
   * omem under an agent host and be taken back by the re-run (agents/hosted.ts). Set by the runner.
   */
  hostSlot?: string;
  /**
   * Asked when the session is full for good (acp/compaction.ts): true hands the rest back to the caller, which
   * has an AI without a token cap for it (run/handover.ts); otherwise a new session of this one goes on.
   */
  leaveFull?: () => boolean | Promise<boolean>;
  doubaoTurn?: { sessionId: string; queryId: string; replyId?: string; deadline?: number };
  onDoubaoTurn?: (turn: NonNullable<AgentRequest["doubaoTurn"]>) => unknown;
};

export async function aiUsageText(profile: AgentProfile, access?: string, selection?: Execution) {
  const label = [backendLabel(profile.id), await modelLabel(profile.model, profile.id) || "默认模型", profile.effort ?? "默认强度", access].filter(Boolean).join(" · ");
  const by = selection && { flow: "流程指定", user: "本人指定", auto: "任务选型" }[selection.source];
  return `使用 AI：${label}${selection ? `（${by}：${selection.reason}）` : ""}`;
}

export type AgentProbe = {
  agent: string;
  modes: string[];
  options: { id: string; category: string | null; current: string | null; values: string[] }[];
  /** Effort levels per model: agents (traex) offer reasoning effort only once a model that has it is selected. */
  effortsByModel?: Record<string, string[]>;
  /** Display names reported by the backend, keyed by the offered model ID. */
  modelNames?: Record<string, string>;
  /** What the agent says about each model in its list (description, `_meta`): limits a provider tells there reach the chooser this way. */
  modelNotes?: Record<string, string>;
};
/** Why a run failed; used to decide whether a fallback backend/model is worth trying. */
/** `catalog`: the agent listed fewer models or thinking levels than it is known to have (acp.ts openAcp): openAcp tries fresh sessions itself; the runner does not move a named run elsewhere for it. */
/** `refused`: the provider's safeguards declined this request (acp.ts `safeguardRefusal`); another backend may answer it. */
export type AgentFailureKind = "queue" | "unavailable" | "idle" | "rate-limit" | "quota" | "catalog" | "refused" | "other";
export type AgentResult = {
  /** Actual model ID when confirmed by the backend. */
  model?: string;
  /** Latest measured context occupancy, not cumulative billed tokens. */
  contextUsage?: { used: number; size: number };
  /** The session has been compacted as often as it may be: the next turn starts a new one. */
  worn?: boolean;
  /** Everything the agent said this turn, narration between tool calls included. */
  text: string;
  /** What it said after its last tool call: the reply to show (falls back to text). */
  reply?: string;
  /** The turn ended without its answer (unfinishedReply): for callers whose product is that answer. */
  unfinished?: boolean;
  stopReason: string;
  sessionId?: string;
  agent: string;
  probe?: AgentProbe;
};
/**
 * A turn's text for a session: the standing instructions go in front only in a new session that
 * did not take them as its system prompt. A resumed session already has them.
 */
export function withInstructions(session: { resumed: boolean; system?: boolean }, system: string | undefined, text: string) {
  return !system || session.resumed || session.system ? text : `${system}\n\n---\n\n${text}`;
}

export type InstructionParts = { common: number; role: number; environment: number; lessons: number; lessonCount: number; skills: number; context?: number; task?: number };

/** withInstructions, reporting what the turn sent (a `prompt` event: the run page's “上下文” card). */
export function sessionPrompt(session: { resumed: boolean; system?: boolean }, req: Pick<AgentRequest, "system" | "parts" | "scene" | "capabilities" | "contextChars">, text: string, emit: (e: AgentEvent) => void) {
  const out = withInstructions(session, req.system, text);
  const via = !req.system ? "none" : session.system ? "system" : session.resumed ? "resumed" : "message";
  const context = req.contextChars ?? 0;
  emit({ type: "prompt", scene: req.scene, via, systemSent: via === "system" || via === "message", omemAccess: req.capabilities?.omemAccess, localTools: req.capabilities?.localTools, instructions: req.system?.length ?? 0, message: out.length, ...(req.parts ? { parts: { ...req.parts, context, task: text.length - context } } : {}), texts: { ...(req.system ? { system: req.system } : {}), message: text } });
  return out;
}

/** The part of an agent's output meant as the answer. */
export const replyOf = (r: { text: string; reply?: string }) => (r.reply && r.reply.trim() ? r.reply : r.text);

/**
 * Agents narrate between tool calls ("我先核对…", "已查到…") and then write the answer. The
 * narration has been shown as live progress; the reply is the text after the last tool call.
 * A very short closing line after a final tool call ("已记下") keeps the segment before it, and text
 * after attaching buttons to a written answer is left out (cutSegment).
 */
export function replyFromSegments(segments: string[]): string | undefined {
  const sealed = (segments as Sealable)[AFTER_BUTTONS];
  const kept = segments.map((x, i) => ({ text: x.trim(), afterButtons: sealed?.has(i) ?? false })).filter((x) => x.text);
  // Text after attaching buttons to an answer already written is a closing remark about it: the answer ends before.
  if (kept.length >= 2 && kept[kept.length - 1].afterButtons) return kept[kept.length - 2].text;
  const parts = kept.map((x) => x.text);
  if (parts.length < 2) return undefined;
  const last = parts[parts.length - 1];
  return last.length < 80 ? `${parts[parts.length - 2]}\n\n${last}` : last;
}
/**
 * Calls that are not a step of the work: attaching next-step buttons to the answer (`suggest_next`,
 * whatever prefix the backend gives its title) and loading tool definitions (Claude Code's
 * `ToolSearch`). Text on both sides of them is one stretch of the answer.
 */
export const KEEPS_REPLY_TOGETHER = /(?:^|[\s.:/_])suggest_next$|^ToolSearch$/;
const ATTACHES_BUTTONS = /(?:^|[\s.:/_])suggest_next$/;
/**
 * How much text before attaching buttons means the answer is already written. A lead-in before the call
 * ("正在附上下一步按钮，然后给结论") runs to about 150 characters; an answer written first, 600 and up.
 */
export const ANSWER_BEFORE_BUTTONS = 300;
const AFTER_BUTTONS = Symbol("afterButtons");
type Sealable = string[] & { [AFTER_BUTTONS]?: Set<number> };
/**
 * A tool call starts: a new text segment, unless the call is one of KEEPS_REPLY_TOGETHER. Attaching buttons
 * after the answer is written opens a segment of its own, left out of the reply: Claude still adds a line
 * there ("The answer above is my full reply…") or repeats the whole answer, whatever the tool result says.
 */
export function cutSegment(segments: string[], title?: string | null) {
  const last = segments.length - 1;
  if (!segments[last].trim()) return;
  if (title && ATTACHES_BUTTONS.test(title.trim()) && segments[last].trim().length >= ANSWER_BEFORE_BUTTONS && !(segments as Sealable)[AFTER_BUTTONS]?.has(last)) {
    segments.push("");
    ((segments as Sealable)[AFTER_BUTTONS] ??= new Set()).add(last + 1);
    return;
  }
  if (title && KEEPS_REPLY_TOGETHER.test(title.trim())) {
    if (!segments[last].endsWith("\n\n")) segments[last] += "\n\n";
    return;
  }
  segments.push("");
}
/** A tool call written out as text: the model meant to call it, the turn ended instead. */
const LEAKED_CALL = /^\s*<[/|｜]*\s*(?:mcp__\w+|(?:\w+:)?(?:invoke|function_calls?|tool_calls?)\b|DSML).*$/gim;
/**
 * Whether a turn stopped before its answer: nothing said after the last tool call but a line of narration before
 * it, or a tool call written out as text. Some models end a turn right after thinking about the next query.
 * Many runs end this way on purpose (their last act is a tool call), so it is only reported here.
 */
export function unfinishedReply(segments: string[]) {
  if (!segments.some(s => s.trim())) return true;
  const last = segments[segments.length - 1].trim(), rest = last.replace(LEAKED_CALL, "").trim();
  if (last && rest === last) return false;
  // An answer already written, then one more call or a stray tag after it, stands.
  return (last ? rest : segments.findLast(s => s.trim())!.trim()).length < ANSWER_BEFORE_BUTTONS;
}
/** A failed turn can suggest this member's own login without quoting the host's account log. */
export class MemberLoginError extends Error {
  readonly login: { userId: string; backend: string };
  constructor(message: string, userId: string, backend: string) {
    super(message);
    this.login = { userId, backend };
  }
}

/** Error carrying a retryable classification (provider queue / rate limit / idle-after-queue). */
export function agentRunError(message: string, kind: AgentFailureKind, queued = false, model?: string): Error & { kind: AgentFailureKind; queued: boolean; model?: string } {
  const e = new Error(message) as Error & { kind: AgentFailureKind; queued: boolean; name: string; model?: string };
  e.name = "AgentRunError";
  e.kind = kind;
  e.queued = queued;
  e.model = model;
  return e;
}
/** The selected model or level could not be used. Retrying the entire review with the same selection adds no evidence. */
export function unavailableSelection(message: string, model?: string, fallback = false) {
  return Object.assign(agentRunError(message, fallback ? "unavailable" : "other", false, model), { unavailableSelection: true });
}
export function selectionFailed(error: unknown) {
  return isAgentRunError(error) && (error.kind === "catalog" || (error as { unavailableSelection?: boolean }).unavailableSelection === true);
}
export function isAgentRunError(e: unknown): e is Error & { kind: AgentFailureKind; queued?: boolean; model?: string } {
  return e instanceof Error && (e as { name?: string }).name === "AgentRunError";
}
