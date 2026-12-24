import type { KeyWait } from "../types.ts";

/** Runs of this process waiting in an API key's minute queue, and since when: what the run list says about them while they do. */
const waiting = new Map<string, number>();

/**
 * Every event of a run comes through here; anything but another “still waiting” means it went on. A helper
 * working beside it (a guest answer's lookup, `phase`) says nothing about the run's own turn.
 */
export function noteKeyWait(runId: string, type: string, data: unknown) {
  const { keyWait, phase } = (data ?? {}) as { keyWait?: KeyWait; phase?: string };
  if (phase === "lookup") return;
  const wait = type === "status" ? keyWait : undefined;
  if (wait?.open) waiting.set(runId, Date.now() - wait.ms);
  else waiting.delete(runId);
}

export const forgetKeyWait = (runId: string) => { waiting.delete(runId); };

export function keyWaitReason(runId: string): string | null {
  const since = waiting.get(runId);
  if (since === undefined) return null;
  const ms = Date.now() - since;
  return `按 API key 的每分钟限额排队，已等 ${ms < 100_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`}`;
}
