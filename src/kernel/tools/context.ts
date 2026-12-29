import type { CallReaders } from "../identity/run-subjects.ts";
import type { App } from "../../core/app.ts";
import type { CommandSandbox } from "../agent/commands/command-executor.ts";

// Browser and replay add their optional fields next to the types they own.
export interface ToolContext extends CallReaders {
  /** The request came from a sandbox with no access to this host's files. */
  via?: "cloud-http";
  /** The token this context was looked up by: a tool that runs a protected command for the agent (run_protected_command) runs it as this run, through the command gate. */
  token?: string;
  /** Host-only identity of the ACP prompt currently using this token and the command wrappers. */
  commandTurn?: string;
  /**
   * The token's commands run in prompts (an ACP session with the command gate): a declared command with no
   * `commandTurn` then comes from the backend itself between turns (a CLI checking its plugin sources at start).
   */
  commandTurns?: boolean;
  /** Account whose HOME the local process sees. Defaults to the machine login. */
  commandHomeUser?: string | null;
  commandSandbox?: CommandSandbox;
  /** Issued only to an isolated temporary observation, never read from tool arguments. */
  observationOnly?: boolean;
  /** Digest of process-level access a new tool token cannot replace on restart. */
  processAccess?: string;
  /** Host-selected directory for browsers opened locally by this run. */
  browserProfilesRoot?: string;
  app: App;
  itemStepOperation?: { id: string; recheck: boolean };
  runId: string | null;
  /** Default space for tools that take an optional `space`. */
  spaceId: string;
  /** Spaces the caller may read; null = all. */
  spaces: string[] | null;
  /** Selected material spaces at the start of a plugin turn, for source tools only. */
  sourceSpaces?: string[];
  /** Spaces the caller may write, when narrower than `spaces` (related spaces are read-only). */
  writable?: string[];
  /** Cross-device board writes include memories, pages and items only. */
  boardAccess?: "read" | "write";
  /** A task received from a peer. Its tool token owns the authorized chat continuations. */
  incomingWork?: { chatPages: Map<string, string> };
  /** Skills explicitly assigned to a guest profile or cross-device board actor. */
  profileSkills?: string[];
  /** Item discovery only; never grants ordinary read or write tool access. */
  itemDiscoverySpaces?: string[] | null;
  tools: Set<string> | null;
  actor: "agent" | "user";
  /** The authenticated caller. Items, preferences and cards are per user, including calls without a run. */
  userId: string;
  /** Feishu chats this run may post into through the bot; null = any, [] or absent = none. */
  larkChats?: string[] | null;
  /** Provenance of what the model produced. */
  agentProfile?: string;
  model?: string | null;
  effort?: string | null;
  /** Posts become drafts the owner approves before they are sent. */
  larkDraft?: boolean;
  /** Posts go out as this one of lark.bots (its conversations); the main bot otherwise. */
  larkBot?: string;
  /** Feishu messages may buzz people (urgent) / go to some members only (private): rules that allow it, the owner's own runs. */
  larkPowers?: { urgent: boolean; private: boolean };
  /** This call was approved by the owner (a held call running after the OK): do not hold it again. */
  approved?: boolean;
  /** Who answered that approval (set by the approval executor only). */
  approvedBy?: string;
  /** Set only for the exact call approved by the holder of a borrowed account. */
  accountGrant?: string;
  /** Snapshot of the concrete target of a pending approval, checked again before execution. */
  approvalTarget?: string;
  /** Feishu user for this call, saved with the approval so replay uses the same identity. */
  larkUserId?: string;
  /** A document approval by the member whose identity this rule is using. */
  larkApproved?: boolean;
  /** Single-invocation rule approval. A tool can still require its own confirmation. */
  operationGrant?: { key: string; expiresAt: number; approver: string; resolved?: { from: unknown; target: string } };
  /** A person pressed an object's action button on this item's page (src/loops/flows/object-actions.ts): the call is about that item and object. */
  objectAction?: { item: string; object: string };
  /** The call makes or changes something on a platform in the caller's own name (src/loops/flows/plugins/object-create.ts): a connection someone shared with them does not count. */
  ownLogin?: boolean;
  /** Built-in role of the run (ingest, dreamer…); background roles must cite sources for memories. */
  role?: string;
  /** Agent spec running, if any: its experience/preference memories are its own. */
  spec?: string;
  /** A review check running under another name than its role or spec (a second look, `<check>@复看`). */
  check?: string;
  /** The review checks this session covers when they are several (review/sessions.ts): each hand-in names its own. */
  checks?: string[];
  /** This review session runs on another device's AI: `code_workspace` reads the checkout here for it, and only reads. */
  awayReview?: boolean;
  /** Comparison run: writes are recorded for grading, never applied. */
  shadow?: { parentRunId: string | null };
  /** The plugin whose agent is running (docs/v2/plugins.md): plugin_query / plugin_put work on its records. */
  plugin?: string;
  /** An outside Agent on a paired device (peer-agent.ts): review_branch makes it the reviewer. */
  peer?: { caller: string; session: string };
}
