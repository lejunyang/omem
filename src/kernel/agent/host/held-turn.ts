import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { revokeToolToken } from "../../tools/tokens.ts";
import { SessionHandover } from "../acp/compaction.ts";
import { takeRestart } from "../run/profiles.ts";
import type { PreparedRun } from "../run/prepare.ts";
import { restoreAccount, type HostAccess, type HeldInput } from "./host-access.ts";
import { claimHost, stopHost, type HostRow } from "./hosted.ts";

/** A held turn already received its prompt. Rebuild its access before connecting;
 * if that fails, shut down the old process and surface the failure to its caller. */
export async function resumeHeldTurn(app: App, row: HostRow, profile: AgentProfile, input: HeldInput, kind: string | undefined,
  prepare: (p: AgentProfile) => Promise<PreparedRun>) {
  const slot = { runId: row.run_id, slot: row.slot };
  let prep: PreparedRun;
  try {
    const ai: { model?: string | null; effort?: string | null; access?: HostAccess } = row.ai ? JSON.parse(row.ai) : profile;
    const original = { ...profile, model: ai.model ?? undefined, effort: ai.effort ?? undefined };
    prep = await prepare(await restoreAccount(app, input, original, ai.access, kind));
  } catch (error) {
    await stopHost(app, row);
    throw error;
  }
  try {
    if (row.cwd !== prep.cwd) {
      await stopHost(app, row);
      throw new Error("托管进程的工作目录已变化。请核对上轮结果后再重试。");
    }
    const attached = await claimHost(app, slot, profile.id, prep.cwd, prep.mcp.token, prep.profile);
    if (!attached) return;
    await takeRestart(app, slot.runId);
    const { openAcp } = await import("../acp/acp.ts");
    const handle = await openAcp(prep.profile, {
      app, host: slot, attached, cwd: prep.cwd, mcp: prep.mcp, workspace: prep.workspace,
      ownSandbox: prep.isolation.box, signal: input.signal, handover: true,
    }, input.onEvent ?? (() => {}));
    let handover: SessionHandover;
    try {
      const result = await handle.prompt("", input.onEvent ?? (() => {}), input.signal);
      return { ...result, profileId: profile.id, ai: { profile: profile.id, model: prep.profile.model, effort: prep.profile.effort } };
    } catch (error) {
      if (!(error instanceof SessionHandover)) throw error;
      handover = error;
    } finally { handle.close(); }
    await handle.stopped;
    return handover;
  } finally { await revokeToolToken(prep.token); }
}
