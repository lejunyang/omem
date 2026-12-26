import { seqMap } from "../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

// Its own file: the worker belongs to the first app that starts it in a process.
it("lets the bulk digest take a third of the background slots, so jobs over several spaces move together", async () => {
  const app = await testApp();
  app.config.concurrency = 6;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  registerHandler("triage", async () => { await gate; });
  const batches = await seqMap([1, 2, 3], (n) => createRun(app, { userId: "owner", kind: "triage", title: `分级第 ${n} 批` }));
  await startWorker(app);
  try {
    expect(await seqMap(batches, async (b) => (await getRun(app, b.id)).status)).toEqual(["running", "running", "queued"]);
    expect(await queueReason(app, await getRun(app, batches[2].id))).toMatch(/等存量整理空位：同时最多 2 个，正在运行 2 个/);
  } finally {
    release();
  }
  for (const b of batches) expect((await waitForRun(app, b.id)).status).toBe("done");
});
