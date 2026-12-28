import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { truncate } from "../../../core/util.ts";
import { NetworkUnavailableError } from "../egress/network-policy.ts";
import { sessionPrompt, type AgentEvent, type AgentRequest, type AgentResult } from "../types.ts";
import { openAcp, type AcpOpenOptions } from "./acp.ts";
import { handoverTask, MAX_HANDOVERS, SessionHandover } from "./compaction.ts";

type Request = AgentRequest & { app?: App; beforeResume?: AcpOpenOptions["beforeResume"]; newSessionMeta?: AcpOpenOptions["newSessionMeta"] };

/**
 * One prompt turn against an ACP agent (Codex/TraeX/Claude Code adapters…). A session whose context is full
 * again after its last compaction hands over to a new one, which gets the task and the handover
 * (compaction.ts), unless the caller has another AI for the rest (`leaveFull`); `note`: a handover an
 * earlier session already wrote for this turn.
 */
export async function runAcp(profile: AgentProfile, req: Request, emit: (e: AgentEvent) => void, note?: string): Promise<AgentResult> {
  for (let moved = 0; ; moved++) {
    try {
      return await oneSession(profile, note ? { ...req, resumeSessionId: undefined } : req, emit, note, moved < MAX_HANDOVERS);
    } catch (e) {
      if (!(e instanceof SessionHandover) || await req.leaveFull?.()) throw e;
      note = e.note;
      emit({ type: "status", text: `${e.message}，换第 ${moved + 2} 个会话接着做。交接：\n${truncate(note, 1500)}` });
    }
  }
}

async function oneSession(profile: AgentProfile, req: Request, emit: (e: AgentEvent) => void, note: string | undefined, handover: boolean): Promise<AgentResult> {
  const host = req.hostSlot && req.runId && !req.probe ? { runId: req.runId, slot: req.hostSlot } : undefined;
  const handle = await openAcp(profile, { app: req.app, runId: req.runId, signal: req.signal, cwd: req.cwd, workspace: req.workspace, ownSandbox: req.ownSandbox, cleanup: req.cleanup, newSessionMeta: req.newSessionMeta, mcp: req.mcp, extraMcp: req.extraMcp, allowWrites: req.allowWrites, modes: req.modes, fullAccess: req.fullAccess, backendFull: req.backendFull, acpWritable: req.acpWritable, env: req.env, resumeSessionId: req.resumeSessionId, beforeResume: req.beforeResume, system: req.system, probe: req.probe, reviewFallback: req.reviewFallback, strictSelection: req.strictSelection, queueTimeoutMs: req.queueTimeoutMs, relay: req.relay, host, handover }, emit);
  let replaced = false;
  try {
    if (req.probe) return { text: "", stopReason: "probe", agent: handle.agent, probe: handle.probe };
    if (req.signal?.aborted) throw new Error("CANCELLED");
    const prompt = handle.resumed ? req.prompt : req.freshPrompt ?? req.prompt;
    return await handle.prompt(sessionPrompt(handle, req, note ? `${handoverTask(note)}\n\n---\n\n${prompt}` : prompt, emit), emit, req.signal);
  } catch (e) {
    replaced = e instanceof SessionHandover;
    throw e;
  } finally {
    if (req.signal?.reason instanceof NetworkUnavailableError) { handle.close(); await handle.stopped; }
    else if ((!req.persistSession || replaced) && !handle.resumed) await handle.discard();
    else handle.close();
    // The next session takes over this one's place under the agent host.
    if (replaced) await handle.stopped;
  }
}
