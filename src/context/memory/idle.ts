import type { App } from "../../core/app.ts";
import { idleParams, IDLE_SQL, type IdleMemory } from "../../kernel/agent/run/idle-memories.ts";
import { backgroundRows } from "../search/read-process.ts";

/**
 * idleMemories off the main thread: it reads every recall of ninety days for each candidate, and held the
 * service for minutes when they were not in memory.
 */
export async function idleMemoriesAside(app: App, candidates: { id: string }[] | null, asOf: string, budgetMs?: number): Promise<IdleMemory[]> {
  if (candidates && !candidates.length) return [];
  return backgroundRows<IdleMemory>(app, "idle-memories", IDLE_SQL, idleParams(candidates, asOf), budgetMs);
}
