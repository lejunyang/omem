import type { RunContext } from "../../../kernel/agent/run/runs.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";

/** Keys name a stage of this run, including its batch/round when there is more than one. */
export async function stageResult<T>(ctx: Pick<RunContext, "app" | "run" | "event" | "signal">, key: string, label: string, work: () => Promise<T>): Promise<T> {
  const saved = (await getRun(ctx.app, ctx.run.id)).output.stageResults as Record<string, T> | undefined;
  if (saved && Object.hasOwn(saved, key)) {
    ctx.event("status", { text: `沿用已完成的${label}` });
    return saved[key];
  }
  const result = await work();
  if (ctx.signal.aborted) throw new Error("CANCELLED");
  const stages = (await getRun(ctx.app, ctx.run.id)).output.stageResults ?? {};
  await setRunOutput(ctx.app, ctx.run.id, { stageResults: { ...stages as object, [key]: result } });
  return result;
}
