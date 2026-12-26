import { dbTurn } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { codeRuns, findPlugin, loadCode, unloadCode } from "../registry.ts";

/** At most one try a minute: one that dies again at once is not started for every message. */
const PAUSE_MS = 60_000;
const tries = new Map<string, { at: number; done: Promise<boolean> }>();

/** An isolated plugin whose process exited is loaded once more; whoever asks meanwhile waits for the same try. False: it does not run. */
export function restartPlugin(app: App, id: string): Promise<boolean> {
  const last = tries.get(id);
  if (last && Date.now() - last.at < PAUSE_MS) return last.done;
  const p = findPlugin(id);
  if (!p || !codeRuns(p)) return Promise.resolve(false);
  const done = dbTurn(async () => {
    unloadCode(p);
    try { await loadCode(app, p); }
    catch (error) { unloadCode(p); throw error; }
    console.warn(`[omem] 插件 ${id} 的进程退出了，已重新启动`);
    return true;
  }).catch((e) => { console.warn(`[omem] 插件 ${id} 没能重新启动：${(e as Error).message}`); return false; });
  tries.set(id, { at: Date.now(), done });
  return done;
}
