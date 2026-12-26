import type { App } from "../../core/app.ts";
import { readProcess, SearchTimeout } from "./read-process.ts";
import { searchStage } from "./trace.ts";
import type { TextKind, TextMatch, TextQuery } from "./text-index.ts";

/** Preserve the search lane, deadline and diagnostics without exposing SQL to callers. */
export async function queryText<K extends TextKind>(app: App, stage: string, kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
  try { return await searchStage(stage, () => readProcess(app).request<TextMatch<K>[]>({ op: "text-query", kind, args, stage })); }
  catch (e) { if (e instanceof SearchTimeout) return []; throw e; }
}
