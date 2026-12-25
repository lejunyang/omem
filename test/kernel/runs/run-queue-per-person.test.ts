import { seqMap } from "../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";
import { one, run, dbTurn } from "../../../src/core/db.ts";

it("gives each person their own conversation slots: one person's long turns do not hold up another's", async () => {
  const app = await testApp();
  app.config.interactiveConcurrency = 2;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  registerHandler("ask", async ctx => { if (ctx.run.input.block) await gate; });
  const mine = await seqMap(Array.from({ length: 3 }), (_, i) => createRun(app, { userId: "owner", kind: "ask", title: `本人的对话 ${i}`, input: { block: true, answer: true } }));
  const theirs = await createRun(app, { kind: "ask", title: "小王的对话", userId: "wang", input: { block: true, answer: true } });
  const legacy = await dbTurn(async () => {
    const legacy = await createRun(app, { kind: "ask", title: "旧版子运行", userId: "wang", parentId: theirs.id, input: { block: true, answer: true } });
    await run(app.db, "update runs set user_id=null, beneficiary_id=null, identity_id=null where id=?", legacy.id);
    return legacy;
  });
  await startWorker(app);
  try {
    expect(await seqMap(mine, async r => (await getRun(app, r.id)).status)).toEqual(["running", "running", "queued"]);
    expect((await getRun(app, theirs.id)).status).toBe("running");
    expect((await getRun(app, legacy.id)).status).toBe("running");
    expect(await one(app.db, "select user_id,beneficiary_id,identity_id from runs where id=?", legacy.id))
      .toEqual({ user_id: null, beneficiary_id: "wang", identity_id: "wang" });
    const pending = await createRun(app, { kind: "ask", userId: "wang", title: "等成员自己的空位", input: { answer: true } });
    expect(await queueReason(app, pending)).toMatch(/每人同时最多 2 个，正在运行 2 个/);
    expect(await queueReason(app, await getRun(app, mine[2].id))).toMatch(/每人同时最多 2 个，正在运行 2 个/);
    release();
    for (const r of [...mine, theirs, legacy, pending]) expect((await waitForRun(app, r.id)).status).toBe("done");
  } finally { release(); }
});
