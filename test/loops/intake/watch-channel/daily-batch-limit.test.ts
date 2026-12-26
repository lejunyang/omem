import { afterEach, expect, it, vi } from "vitest";
import { prefilterBatch } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { run } from "../../../../src/core/db.ts";
import { createRun, type Run, type RunKind } from "../../../../src/kernel/agent/run/runs.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { testApp } from "../../../helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("counts only handled ask batches from local midnight in the same conversation", async () => {
  const app = await testApp();
  try {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(midnight.getTime() + 3_600_000);
    const context = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: ["oc_project"], knobs: { listen: "all", perDay: 2 } });
    const conversationId = context.conversationId!;
    async function batch(status: Run["status"], options: { kind?: RunKind; lane?: string; time?: number; output?: Record<string, unknown> } = {}) {
      const { kind = "ask", lane = conversationId, time = midnight.getTime(), output = {} } = options;
      const r = await createRun(app, { userId: "owner", kind, lane, title: "配额用例" });
      await run(app.db, "update runs set status = ?, created_at = ?, output = ? where id = ?", status, new Date(time).toISOString(), JSON.stringify(output), r.id);
    }
    await batch("done", { time: midnight.getTime() - 1 });
    await batch("done", { output: { prefiltered: "不用看" } });
    await batch("queued");
    await batch("failed");
    await batch("cancelled");
    await batch("done", { kind: "first-look" });
    await batch("done", { lane: "another-conversation" });
    await batch("running");
    const messages = [{ text: "退款按钮报错", meta: {} }];
    expect(await prefilterBatch(app, conversationId, messages)).toBeNull();
    await batch("done");
    expect(await prefilterBatch(app, conversationId, messages)).toBe("今天已经处理了 2 批，到了这个关注每天的上限（2）");
    expect(await prefilterBatch(app, conversationId, [{ text: "@助手 退款按钮报错", meta: { addressed: true } }])).toBeNull();
  } finally {
    app.db.close();
  }
});

it("每天只处理一批时，预筛扣掉正在判断的这一批，其他入口仍把它算在内", async () => {
  const app = await testApp();
  try {
    const context = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: ["oc_project"], knobs: { listen: "all", reply: "none", perDay: 1 } });
    const lane = context.conversationId!;
    const messages = [{ text: "请确认进度", meta: { speaker: "小王" } }];
    const screen = async () => {
      const current = await createRun(app, { userId: "owner", kind: "ask", lane, title: "处理群消息", taken: true });
      const result = await prefilterBatch(app, lane, messages, undefined, { ref: current.id, reason: () => {} });
      return { id: current.id, result };
    };
    const first = await screen();
    expect(first.result).toBeNull();
    expect(await prefilterBatch(app, lane, messages)).toContain("已经处理了 1 批");
    await run(app.db, "update runs set status = 'done' where id = ?", first.id);
    expect((await screen()).result).toContain("已经处理了 1 批");
  } finally {
    app.db.close();
  }
});
