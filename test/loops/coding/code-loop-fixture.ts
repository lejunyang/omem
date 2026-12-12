import "../../../src/kernel/agent/jobs.ts";
import { trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { __testHandlers, addRunEvent, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

/** Run a queued run's handler the way the worker does, and mark it finished. */
export async function work(app: ReturnType<typeof testApp>, id: string) {
  run(app.db, "update runs set status = 'running' where id = ?", id);
  const r = getRun(app, id);
  const out = await __testHandlers.get(r.kind)!({
    app, run: r, signal: new AbortController().signal,
    event: (type, data) => addRunEvent(app, id, type, data),
    output: (data) => setRunOutput(app, id, data),
  }) as Record<string, unknown>;
  setRunOutput(app, id, out ?? {});
  run(app.db, "update runs set status = 'done' where id = ?", id);
  trySettleCodeChain(app, id);
  return out as { verdict: string; continuedRunId?: string };
}
