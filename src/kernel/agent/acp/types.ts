import type { App } from "../../../core/app.ts";
import type { AgentEvent, AgentProbe, AgentRequest, AgentResult, SessionCleanup } from "../types.ts";

export type AcpOpenOptions = {
  ownSandbox?: AgentRequest["ownSandbox"];
  workspace?: AgentRequest["workspace"];
  app?: App;
  runId?: string | null;
  signal?: AbortSignal;
  cwd: string;
  cleanup?: SessionCleanup;
  /** Adapter options for session/new only. Never sent when resuming a user's conversation. */
  newSessionMeta?: Record<string, unknown>;
  mcp?: AgentRequest["mcp"];
  extraMcp?: AgentRequest["extraMcp"];
  allowWrites?: boolean;
  modes?: string[];
  fullAccess?: boolean;
  backendFull?: boolean;
  acpWritable?: boolean;
  env?: Record<string, string>;
  /** Continue an earlier agent session (resume, or load when only that is offered). */
  resumeSessionId?: string;
  /** Some adapters need to list an older session on this connection before it can be resumed. */
  beforeResume?: (list: () => Promise<unknown>) => Promise<unknown>;
  /** Standing instructions, as the session's system prompt when the agent takes one. */
  system?: string;
  probe?: boolean;
  reviewFallback?: boolean;
  strictSelection?: AgentRequest["strictSelection"];
  /** Max time to wait in the provider queue before failing with kind="queue". 0 = unlimited. */
  queueTimeoutMs?: number;
  /** How the agent's requests wait in an API key's minute queue in omem's relay, asked per request (the process's current turn may be an answer or not). */
  relay?: AgentRequest["relay"];
  /**
   * A run's turn that may live on through a restart of omem (agents/hosted.ts): which run and which of
   * its roles or checks. One a host already holds for it is taken back instead of starting a new one.
   */
  host?: { runId: string; slot: string };
  attached?: import("../host/hosted.ts").Attached;
  /** Full again after its last compaction, the session writes a handover and prompt() throws it (compaction.ts SessionHandover). Without it the turn ends with what it has. */
  handover?: boolean;
};

/**
 * A connected ACP agent session that can take several prompt turns. Threads
 * keep one alive between messages so the agent keeps its own working context
 * (files read, tool results); one-shot runs open, prompt once and close.
 */
export type AcpHandle = {
  sessionId: string;
  agent: string;
  /** true when an earlier session was resumed (the agent remembers it). */
  resumed: boolean;
  /** true when the standing instructions went in as the session's system prompt. */
  system: boolean;
  alive(): boolean;
  retargetHost?(runId: string, slot: string): void;
  prompt(text: string, emit: (e: AgentEvent) => void, signal?: AbortSignal): Promise<AgentResult>;
  close(): void;
  stopped?: Promise<void>;
  /** Remove an omem-owned temporary session from the backend list, when advertised. */
  discard(): Promise<void>;
  /**
   * Hand words to the turn in progress without waiting for it to call a tool (codex-acp's
   * `_session/steering`): "injected" when the turn took them; otherwise the caller keeps them for later.
   */
  steer(text: string): Promise<"injected" | "idle" | "unsupported" | "failed">;
  /** A command the agent runs is under way in this turn (words steered in now can make the agent move it to the background). */
  runningCommand?(): boolean;
  probe?: AgentProbe;
};
