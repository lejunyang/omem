import type { IngestInput } from "../../../../../src/context/sources/jobs/ingest-schedule.ts";
import { sourceLineCount } from "../../../../../src/context/sources/store.ts";
import type { App } from "../../../../../src/core/app.ts";
import { addRunEvent, getRun } from "../../../../../src/kernel/agent/run/runs.ts";

/** 假 Agent 用 read_source 读了这一批（或其中几份）：从这次要读的那行读到最后。 */
export async function openBatch(app: App, runId: string, ids?: string[]) {
  const { sourceIds, sourceStarts } = (await getRun(app, runId)).input as IngestInput;
  for (const id of ids ?? sourceIds)
    await addRunEvent(app, runId, "source-read", { source: id, from: sourceStarts?.[id] ?? 1, to: await sourceLineCount(app, id) });
}
