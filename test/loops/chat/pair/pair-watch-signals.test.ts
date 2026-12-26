import { expect, it, vi } from "vitest";
import { progressSignals } from "../../../../src/loops/chat/pair/pair-signals.ts";
import { noteLiveToolInput, trackLiveProgress } from "../../../../src/loops/chat/live-progress.ts";
import { testApp } from "../../../helpers.ts";

const orders = ["acp-first", "host-first"] as const;
for (const order of orders) for (const finish of orders) {
  it.each(["initial", "late", "arguments"])(`counts four wrapped calls once (${order}, finish ${finish}, %s input)`, timing => {
    const progress = progressSignals(() => 0);
    const args = { query: "项目 A 退款规则" };
    const wrapper = { tool: "search", args };
    const input = timing === "arguments" ? { name: "omem_call", arguments: wrapper } : wrapper;
    for (let n = 1; n <= 4; n++) {
      const id = `call-${n}`;
      const acp = () => progress.event("tool", { id, title: "mcp__omem__omem_call", status: "pending", ...(timing === "late" ? {} : { input }) });
      const host = () => {
        progress.input("omem_call → search", args);
        progress.event("tool-call", { name: "omem_call → search", phase: "start" });
      };
      if (order === "acp-first") { acp(); host(); } else { host(); acp(); }
      if (timing === "late") progress.event("tool", { id, title: "mcp__omem__omem_call", status: "in_progress", input });
      const acpEnd = () => progress.event("tool", { id, title: "mcp__omem__omem_call", status: "completed", input });
      const hostEnd = () => progress.event("tool-call", { name: "omem_call → search", phase: "end" });
      if (finish === "acp-first") { acpEnd(); hostEnd(); } else { hostEnd(); acpEnd(); }
      expect(progress.read().toolCalls).toBe(n);
    }
    expect(progress.read().signals).toEqual(["同一个工具 search 带几乎相同的参数连续调用了 4 次"]);
  });
}

it("late wrapped ACP arguments identify repeated calls without a host event", () => {
  const progress = progressSignals(() => 0);
  for (let n = 1; n <= 4; n++) {
    const id = `call-${n}`;
    progress.event("tool", { id, title: "mcp__omem__omem_call", status: "pending" });
    progress.event("tool", { id, status: "completed", input: { tool: "search", args: { query: "项目 A 退款规则" } } });
  }
  expect(progress.read().toolCalls).toBe(4);
  expect(progress.read().signals).toEqual(["同一个工具 search 带几乎相同的参数连续调用了 4 次"]);
});

it.each(orders)("live projection merges wrapped calls with no queries or timers (%s)", async order => {
  const app = await testApp(), progress = trackLiveProgress(app, "work", { signals: true, now: () => 0 });
  const prepare = vi.spyOn(app.db, "prepare"); vi.useFakeTimers(); const timers = vi.getTimerCount();
  const emit = (type: string, data: object) => app.emit({ type: "run-event", runId: "work", event: { type, data } } as never);
  try {
    for (let n = 1; n <= 4; n++) {
      const id = `call-${n}`, args = { query: "private-value" };
      const acp = () => emit("tool", { id, title: "mcp__omem__omem_call", status: "pending" });
      const host = async () => { noteLiveToolInput(app, "work", "omem_call → search", args); await emit("tool-call", { name: "omem_call → search", phase: "start" }); };
      if (order === "acp-first") { await acp(); await host(); } else { await host(); await acp(); }
      await emit("tool-call", { name: "omem_call → search", phase: "end" });
      await emit("tool", { id, title: "mcp__omem__omem_call", status: "completed", input: { tool: "search", args } });
    }
    expect(progress.read().toolCalls).toBe(4);
    expect(progress.read().signals).toEqual(["同一个工具 search 带几乎相同的参数连续调用了 4 次"]);
    expect(JSON.stringify(progress.read())).not.toContain("private-value");
    expect(prepare).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(timers);
  } finally { progress.close(); vi.useRealTimers(); prepare.mockRestore(); app.db.close(); }
});
