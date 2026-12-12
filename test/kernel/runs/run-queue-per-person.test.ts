import { expect, it } from "vitest";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

it("gives each person their own conversation slots: one person's long turns do not hold up another's", async () => {
  const app = testApp();
  app.config.interactiveConcurrency = 2;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  registerHandler("ask", async ctx => { if (ctx.run.input.block) await gate; });
  const mine = Array.from({ length: 3 }, (_, i) => createRun(app, { userId: "owner", kind: "ask", title: `本人的对话 ${i}`, input: { block: true, answer: true } }));
  const theirs = createRun(app, { kind: "ask", title: "小王的对话", userId: "wang", input: { block: true, answer: true } });
  startWorker(app);
  try {
    expect(mine.map(r => getRun(app, r.id).status)).toEqual(["running", "running", "queued"]);
    expect(getRun(app, theirs.id).status).toBe("running");
    expect(queueReason(app, getRun(app, mine[2].id))).toMatch(/每人同时最多 2 个，正在运行 2 个/);
    release();
    for (const r of [...mine, theirs]) expect((await waitForRun(app, r.id)).status).toBe("done");
  } finally { release(); }
});
