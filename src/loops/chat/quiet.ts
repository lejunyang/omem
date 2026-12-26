import type { App } from "../../core/app.ts";
import { getRun, type Run } from "../../kernel/agent/run/runs.ts";
import { messagesById } from "../../kernel/agent/session/threads.ts";
import { hostToldOwner } from "../coding/tasks/code-chain.ts";

/**
 * Saying nothing is a tool call (stay_quiet), never a word in the answer. A run nobody waits on may
 * end without a reply: a wake-up, a watched group's batch, a rule's agent, the tasks a delegation
 * handed back, a background role. A turn answering someone's message may not. An answer that is only
 * the word "QUIET" is neither: it goes back to the agent once and is never posted as it is (reply-check.ts).
 */
export async function mayStayQuiet(app: App, run: Run): Promise<boolean> {
  const input = run.input as { wake?: unknown; rule?: unknown; silent?: unknown; meeting?: unknown; mention?: unknown; coordinate?: unknown; fromAsk?: unknown; handoff?: { kind?: string }; conversationId?: string; messageIds?: string[] };
  const collect = (run.input as { metricCollect?: unknown; listenAssist?: unknown }).metricCollect ?? (run.input as { listenAssist?: unknown }).listenAssist;
  if (run.kind === "agent") return !!(input.wake || input.rule || input.silent || input.meeting || input.mention || collect);
  if (run.kind === "ask") {
    if (run.input.passedOn) return false;
    // Tasks handed back for the assistant to settle: the owner needs to hear only what is left for them.
    if (input.handoff?.kind === "code-tasks" || input.handoff?.kind === "design") return true;
    // A round's result the host already put before the owner on its own card: the turn may have nothing to add.
    if (input.handoff?.kind === "code" && (await hostToldOwner(app, input.handoff as { kind: string; runId?: string; workId?: string })).length) return true;
    if (input.handoff || input.coordinate || input.fromAsk || !input.conversationId) return false;
    if (!input.messageIds?.length) return false;
    const added = Array.isArray(run.output.steered) ? run.output.steered : [];
    const msgs = await messagesById(app, input.conversationId, [...input.messageIds, ...added]);
    // Its own wake notes, or what others said in a group it watches; never a person's message to it.
    return msgs.length > 0 && msgs.every((m) => !!m.meta.wake || typeof m.meta.speaker === "string");
  }
  // People's turns elsewhere: a guest's question, the owner's private-chat command, an outside agent.
  return !["front", "guest", "lark-command", "peer-agent"].includes(run.kind);
}

/** Why the run chose to say nothing (stay_quiet), or null when it did not. */
export async function quietReason(app: App, runId: string): Promise<string | null> {
  const v = (await getRun(app, runId)).output.stayQuiet;
  return typeof v === "string" && v ? v : null;
}
