import { dbTurn } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { manifestTrust } from "../trust.ts";
import { codeRuns, findPlugin, loadCode, unloadCode, type LoadedPlugin } from "../registry.ts";

/** At most one try a minute: one that dies again at once is not started for every message. */
const PAUSE_MS = 60_000;
const tries = new WeakMap<LoadedPlugin, { at: number; done: Promise<boolean> }>();

/** An isolated plugin whose process exited is loaded once more; whoever asks meanwhile waits for the same try. False: it does not run. */
export function restartPlugin(app: App, id: string): Promise<boolean> {
  const p = findPlugin(id);
  if (!p || !codeRuns(p)) return Promise.resolve(false);
  const last = tries.get(p);
  if (last && Date.now() - last.at < PAUSE_MS) return last.done;
  const done = dbTurn(async () => {
    if (findPlugin(id) !== p || !codeRuns(p)) return false;
    unloadCode(p);
    if (p.trust === "trusted") p.trust = manifestTrust(app, p);
    if (!codeRuns(p)) return false;
    try { await loadCode(app, p); }
    catch (error) { unloadCode(p); throw error; }
    console.warn(`[omem] 插件 ${id} 的进程退出了，已重新启动`);
    return true;
  }).catch((e) => { console.warn(`[omem] 插件 ${id} 没能重新启动：${(e as Error).message}`); return false; });
  tries.set(p, { at: Date.now(), done });
  return done;
}
