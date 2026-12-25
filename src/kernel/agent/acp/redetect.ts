import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { dbTurn } from "../../../core/db.ts";
import type { ProbeInfo } from "../../../loops/improve/probe.ts";
import { sameModel } from "../backends/models.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import type { AgentEvent } from "../types.ts";

/**
 * Detect a backend's models again because a session did not list the one a run asked for, and save what
 * it lists now (probe.ts saveProbe, which notes renames). A list clearly shorter than the last is the same
 * cut-down catalog the session got, not what the backend has: not saved, null, and the run waits as before.
 * Runs missing a model at the same time share one detection; a saved one is reused for some minutes.
 */
const redetections = new WeakMap<App, Map<string, { at: number; done: Promise<ProbeInfo | null>; found?: boolean }>>();
const REDETECT_REUSE_MS = 10 * 60_000, REDETECT_RETRY_MS = 60_000;
export async function redetectModels(app: App, profile: AgentProfile, emitSetup: (e: AgentEvent) => void): Promise<ProbeInfo | null> {
  if (profile.keyModels || profile.transport !== "acp") return null;
  const userId = accountOf(profile)?.userId;
  const key = `${profile.id}@${userId ?? ""}`;
  const mine = redetections.get(app) ?? new Map();
  redetections.set(app, mine);
  const last = mine.get(key);
  if (last && (last.found === undefined || Date.now() - last.at < (last.found ? REDETECT_REUSE_MS : REDETECT_RETRY_MS))) return last.done;
  emitSetup({ type: "status", text: `${profile.name ?? profile.id} 这次没有列出指定的模型，先重新检测它的模型列表` });
  const entry: { at: number; done: Promise<ProbeInfo | null>; found?: boolean } = { at: Date.now(), done: Promise.resolve(null) };
  entry.done = dbTurn(async (): Promise<ProbeInfo | null> => {
    const { hostAccount } = await import("../../identity/space-jobs.ts");
    const { probeProfile, saveProbe, cachedProbe } = await import("../../../loops/improve/probe.ts");
    const before = await cachedProbe(app, profile.id, userId);
    const probe = await probeProfile({ ...profile, model: undefined, effort: undefined }, app, userId ?? (await hostAccount(app)).userId);
    if (probe.error || !probe.models.length) return null;
    if (before && !before.error && probe.models.length < Math.ceil(distinctModels(before) * 0.8)) return null;
    await saveProbe(app, profile.id, probe, userId);
    return cachedProbe(app, profile.id, userId);
  }).catch(() => null).then((p) => { entry.found = !!p; return p; });
  mine.set(key, entry);
  return entry.done;
}

/** How many models a probe lists, counting once a model also listed under its display name (recordModelId adds those). */
function distinctModels(p: ProbeInfo) {
  const names = Object.entries(p.modelNames ?? {}).filter(([id, name]) => !sameModel(id, name)).map(([, name]) => name);
  const kept: string[] = [];
  for (const m of p.models) if (!kept.some((k) => sameModel(k, m)) && !names.some((n) => sameModel(n, m))) kept.push(m);
  return kept.length;
}
