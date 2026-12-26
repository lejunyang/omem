import { seqMap } from "../../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

it("一个账号同时写的页面比它用的模型能开的少一个，多的留在队列里；花别人额度的算在那个人名下，点名要写的排在批次前面", async () => {
  const app = await testApp();
  app.config.concurrency = 16;
  Object.assign(app.config.agents.capacity, { perModel: 3, limits: [{ profile: "writer", model: "sol", max: 4 }] });
  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  const release = new Map<string, () => void>();
  registerHandler("wiki-write", ctx => new Promise<void>(resolve => { release.set(ctx.run.id, resolve); }));
  const page = (userId: string, parentId?: string) => createRun(app, { kind: "wiki-write", userId, title: "写一页", parentId });
  const parent = async (userId: string, payer = userId, ai: string | null = null) => {
    const { id } = await createRun(app, { kind: "distill", userId, title: "沉淀案例和知识页" });
    await run(app.db, "update runs set status = 'done', payer_id = ?, ai = ? where id = ?", payer, ai, id);
    return id;
  };
  const of = await parent("owner"), batch = await seqMap([1, 2, 3], () => page("owner", of)), asked = await page("owner");
  const borrowed = await page("lin", await parent("lin", "owner"));
  const wide = await parent("wang", "wang", JSON.stringify({ profile: "writer", model: "sol" })), wang = await seqMap([1, 2, 3, 4], () => page("wang", wide));
  const status = (...rs: { id: string }[]) => seqMap(rs, async r => (await getRun(app, r.id)).status);
  await startWorker(app);
  try {
    expect(await status(asked, ...batch, borrowed)).toEqual(["running", "running", "queued", "queued", "queued"]);
    expect(await status(...wang)).toEqual(["running", "running", "running", "queued"]);
    expect(await queueReason(app, await getRun(app, batch[1].id))).toBe("等前面的页面写完：一个账号同时最多写 2 页，正在写 2 页");
    release.get(asked.id)!();
    await waitForRun(app, asked.id);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await status(...batch)).toEqual(["running", "running", "queued"]);
  } finally {
    for (const r of [...batch, asked, borrowed, ...wang]) {
      while (!release.has(r.id)) await new Promise<void>(resolve => setImmediate(resolve));
      release.get(r.id)!();
      await waitForRun(app, r.id);
    }
  }
});
