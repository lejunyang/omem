import "../../../src/kernel/agent/jobs.ts";
import { trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { __testHandlers, addRunEvent, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { run, dbLater } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

/** Run a queued run's handler the way the worker does, and mark it finished. */
export async function work(app: Awaited<ReturnType<typeof testApp>>, id: string) {
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  const r = await getRun(app, id);
  const out = await __testHandlers.get(r.kind)!({
    app, run: r, signal: new AbortController().signal,
    event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)),
    output: (data) => setRunOutput(app, id, data),
  }) as Record<string, unknown>;
  await setRunOutput(app, id, out ?? {});
  await run(app.db, "update runs set status = 'done' where id = ?", id);
  await trySettleCodeChain(app, id);
  return out as { verdict: string; continuedRunId?: string };
}
