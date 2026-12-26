import { seqEvery, seqMap } from "../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { createRun, getRun, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

it("starts conversations beyond 100 waiting background jobs and background jobs beyond busy conversations", async () => {
  const app = await testApp();
  app.config.concurrency = 1;
  app.config.interactiveConcurrency = 1;
  let releaseBackground!: () => void;
  let releaseInteractive!: () => void;
  const backgroundGate = new Promise<void>(resolve => { releaseBackground = resolve; });
  const interactiveGate = new Promise<void>(resolve => { releaseInteractive = resolve; });
  registerHandler("ingest", async ctx => { if (ctx.run.input.block) await backgroundGate; });
  registerHandler("ask", async ctx => { if (ctx.run.input.block) await interactiveGate; });
  const first = await createRun(app, { userId: "owner", kind: "ingest", title: "后台占位", input: { block: true } });
  const backlog = await seqMap(Array.from({ length: 150 }), () => createRun(app, { userId: "owner", kind: "ingest", title: "等待整理" }));
  // A conversation turn a person waits on (inbox.ts marks it `answer`).
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "用户提问", input: { block: true, answer: true } });
  await startWorker(app);
  try {
    expect((await getRun(app, first.id)).status).toBe("running");
    expect((await getRun(app, ask.id)).status).toBe("running");
    const waiting = await seqMap(Array.from({ length: 150 }), () => createRun(app, { userId: "owner", kind: "ask", title: "其他对话", input: { answer: true } }));
    const last = await createRun(app, { userId: "owner", kind: "ingest", title: "后来的后台任务" });
    releaseBackground();
    expect((await waitForRun(app, last.id)).status).toBe("done");
    expect(await seqEvery(backlog, async r => (await getRun(app, r.id)).status === "done")).toBe(true);
    expect(await seqEvery(waiting, async r => (await getRun(app, r.id)).status === "queued")).toBe(true);
    releaseInteractive();
    for (const r of waiting) await waitForRun(app, r.id);
  } finally {
    releaseBackground(); releaseInteractive();
    // Worker owns a process-local interval; Vitest disposes this isolated worker's database.
  }
});

it("leaves a run to whoever made it and works on it itself, a worker with nothing else to do included", async () => {
  const app = await testApp();
  const started: string[] = [];
  registerHandler("ingest", async ctx => { started.push(ctx.run.id); });
  await startWorker(app);
  const own = await createRun(app, { userId: "owner", kind: "ingest", title: "自己接着跑", taken: true });
  const next = await createRun(app, { userId: "owner", kind: "ingest", title: "交给队列" });
  await waitForRun(app, next.id);
  expect(started).toEqual([next.id]);
  const row = await getRun(app, own.id);
  expect(row.status).toBe("running");
  expect(row.startedAt).toBeTruthy();
});
