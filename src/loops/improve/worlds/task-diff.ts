import { join, resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { diffParagraphs, paragraphs } from "../behavior-changes.ts";
import { runInWorld, type WorldJob } from "./host.ts";
import { firstPrompt, taskOf, type Texts } from "./jobs/task-text.ts";

/** A paragraph only one of the two has: `was` in the text sent then, `now` in the one put together again. */
export type TaskDifference = { part: keyof Texts; section: string | null; side: "was" | "now"; text: string };

/** Without what differs between any two runs: their ids, the time of day, the port of the service, where its data directory is. Dates stay: a wrong day is a difference. */
export function settled(text: string, runId: string, home: string) {
  const slash = (s: string) => s.replaceAll("\\", "/");
  return text.replaceAll(home, "<home>").replaceAll(slash(home), "<home>")
    .replace(/<home>[^\s"'`，。）)]*/g, slash)
    .replaceAll(runId, "<run>")
    .replace(/http:\/\/(?:127\.0\.0\.1|localhost):\d+/g, "<omem>")
    .replace(/(\d{4}-\d{2}-\d{2})T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})/g, "$1 <time>")
    .replace(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g, "<time>");
}

/**
 * Whether a data directory still gives a past run what it was given then: the run is started again in a world at the
 * time it began (jobs/task-text.ts, no model is asked), and the first instructions and task it puts together are
 * compared with those in the prompt log, paragraph by paragraph. Nothing back: word for word the same.
 */
export async function taskDifferences(from: App, runId: string, world: Pick<WorldJob, "home" | "out" | "timeoutMs" | "config">): Promise<TaskDifference[]> {
  const run = await getRun(from, runId), was = await firstPrompt(from, runId);
  if (!was) throw new Error(`运行 ${runId} 没有留下提示词原文`);
  const { status, error, output } = await runInWorld({ ...world, at: run.startedAt!, name: "task-text", params: await taskOf(from, run) });
  if (status !== "done") throw new Error(`没能重建运行 ${runId} 的任务文字：${error}`);
  const copy = join(resolve(world.out), "home");
  return (["system", "message"] as const).flatMap(part =>
    diffParagraphs(paragraphs(settled(was[part] ?? "", runId, from.home)), paragraphs(settled(output!.texts[part] ?? "", output!.run, copy)))
      .filter(b => b.kind !== "same").map(b => ({ part, section: b.section ?? null, side: b.kind === "del" ? "was" as const : "now" as const, text: b.text })));
}
