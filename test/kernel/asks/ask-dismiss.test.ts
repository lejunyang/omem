import { describe, expect, it } from "vitest";
import { cancelAsk, createAsk, getAsk, isAwaited, waitForAnswer } from "../../../src/kernel/asks/asks.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("the owner drops a question they do not need answered", () => {
  it("closes an agent's question as lapsed, and leaves the host's decision cards to be answered", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
      const plain = await createAsk(app, { runId: null, userId: "owner", question: "下一步要不要整理成草稿？", options: [{ label: "整理" }], allowText: false });
      const gate = await createAsk(app, { runId: null, userId: "owner", question: "轮到「验收」了，开始吗？", options: [{ label: "开始" }], allowText: false, context: { handler: "flow-stage" } });
      const dismiss = (id: string) => fetch(`${base}/api/asks/${id}/dismiss`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const waiting = waitForAnswer(app, plain.id, 30_000);
      await expect.poll(() => isAwaited(plain.id)).toBe(true);
      expect((await dismiss(plain.id)).status).toBe(200);
      expect(isAwaited(plain.id)).toBe(false);
      expect(await waiting).toMatchObject({ status: "cancelled", lapsed: "本人说不用了" });
      expect((await getAsk(app, plain.id)).status).toBe("cancelled");
      expect((await dismiss(plain.id)).status).toBe(409);
      expect((await dismiss(gate.id)).status).toBe(409);
      expect((await getAsk(app, gate.id)).status).toBe("pending");
      // A sync conflict card may lapse: nothing is done to the worktree.
      const sync = await createAsk(app, { runId: null, userId: "owner", question: "Git 同步有冲突", options: [{ label: "已解决，继续" }, { label: "放弃这次同步" }], allowText: true, context: { handler: "code-sync", codeRunId: "r-none" } });
      expect((await dismiss(sync.id)).status).toBe(200);
      expect((await getAsk(app, sync.id)).status).toBe("cancelled");
    } finally {
      await server.close();
    }
  });

  it("收回提问立即结束所有等待，后面再查的结果相同", async () => {
    const app = await testApp();
    try {
      const a = await createAsk(app, { runId: null, userId: "owner", question: "先处理哪件事？" });
      const waits = [waitForAnswer(app, a.id, 30_000), waitForAnswer(app, a.id, 30_000)];
      await expect.poll(() => isAwaited(a.id)).toBe(true);
      await cancelAsk(app, a.id, "已有安排");
      expect(isAwaited(a.id)).toBe(false);
      const closed = await getAsk(app, a.id);
      expect(closed).toMatchObject({ status: "cancelled", result: "已有安排" });
      expect(await Promise.all(waits)).toEqual([closed, closed]);
      expect(await waitForAnswer(app, a.id, 0)).toEqual(closed);
    } finally { app.db.close(); }
  });

  it("restates a waiting question in sections, and refuses a wall of text", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
      const a = await createAsk(app, { runId: null, userId: "owner", question: "要不要改？", options: [{ label: "改" }], allowText: true });
      const say = (question: string) => fetch(`${base}/api/asks/${a.id}/question`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
      expect((await say("退款金额算错了，原因在订单行的运费分摊。".repeat(30))).status).toBe(400);
      const ok = "退款金额按行算还是按单算？\n\n**现在**\n按单算，部分退款时运费退多了。\n\n**做法**\n- 按行算（推荐）：运费按金额比例退";
      expect((await say(ok)).status).toBe(200);
      expect(await getAsk(app, a.id)).toMatchObject({ status: "pending", question: ok, options: [{ label: "改" }] });
    } finally {
      await server.close();
    }
  });
});
