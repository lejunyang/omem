import { seqMap } from "../../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { createUser } from "../../../../src/core/users.ts";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

it("成员同时最多两件编码交办，第三件排队；别人和本人的不受影响，做完一件接着开始", async () => {
  const app = await testApp();
  app.config.concurrency = 16;
  expect(app.config.agents.capacity.codePerMember).toBe(2);
  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  const release = new Map<string, () => void>();
  registerHandler("code", ctx => new Promise<void>(resolve => { release.set(ctx.run.id, resolve); }));
  const code = (userId: string, n: number) => seqMap(Array.from({ length: n }), (_, i) => createRun(app, { kind: "code", userId, title: `${userId} 的交办 ${i}`, input: {} }));
  const wang = await code("wang", 3), lin = await code("lin", 1), owner = await code("owner", 3);
  const status = (runs: { id: string }[]) => seqMap(runs, async r => (await getRun(app, r.id)).status);
  await startWorker(app);
  try {
    expect(await status(wang)).toEqual(["running", "running", "queued"]);
    expect(await status([...lin, ...owner])).toEqual(["running", "running", "running", "running"]);
    expect(await queueReason(app, await getRun(app, wang[2].id))).toBe("等小王自己的编码空位：成员每人同时最多 2 件，正在进行 2 件");
    release.get(wang[0].id)!();
    await waitForRun(app, wang[0].id);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await status(wang)).toEqual(["done", "running", "running"]);
  } finally {
    for (const r of [...wang, ...lin, ...owner]) {
      while (!release.has(r.id)) await new Promise<void>(resolve => setImmediate(resolve));
      release.get(r.id)!();
      await waitForRun(app, r.id);
    }
  }
});
