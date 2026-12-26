import type { App } from "../../core/app.ts";
import { now } from "../../core/util.ts";
import { idleMemoriesAside } from "../../context/search/asks/ask-vectors.ts";
import { idleMemories, type IdleMemory } from "../../kernel/agent/run/idle-memories.ts";

/**
 * The memories no longer handed along by themselves, for the knowledge section. Counting them reads every
 * recall of ninety days, and sections are built in one go on the main thread: a request reads them ahead in
 * the read process (insights.ts readAhead), and the section takes what is kept here.
 */
type Kept = { at: number; rows: IdleMemory[] | null; reading: Promise<void> | null };
const kept = new WeakMap<App, Kept>();
const LIFE = 180_000, WAIT_MS = 60_000;

export function clearIdleReport(app: App) { kept.delete(app); }

export function loadIdleReport(app: App): Promise<void> {
  const hit = kept.get(app);
  if (hit?.reading) return hit.reading;
  if (hit && Date.now() - hit.at < LIFE) return Promise.resolve();
  const entry: Kept = { at: 0, rows: null, reading: null };
  entry.reading = idleMemoriesAside(app, null, now(), WAIT_MS)
    .then((rows) => { entry.rows = rows; }, (e: Error) => { console.warn("[omem] 没数出一直没用上的记忆：", e.message); })
    .then(() => { entry.at = Date.now(); entry.reading = null; });
  kept.set(app, entry);
  return entry.reading;
}

/** Null: the read ahead failed. Without one (a caller that builds sections directly), counted here. */
export async function idleReport(app: App): Promise<IdleMemory[] | null> {
  const hit = kept.get(app);
  // A little longer than a read ahead stays good, so one that was just good enough is not counted again.
  if (hit && !hit.reading && Date.now() - hit.at < LIFE + 60_000) return hit.rows;
  return idleMemories(app.db, null, now());
}
