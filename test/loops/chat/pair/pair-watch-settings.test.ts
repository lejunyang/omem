import { expect, it, vi } from "vitest";
import { configSchema, pairWatchSchema } from "../../../../src/core/config.ts";
import { settingsPatch } from "../../../../src/kernel/identity/settings-sections.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { createThread, getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { trackLiveProgress, noteLiveToolInput } from "../../../../src/loops/chat/live-progress.ts";
import { progressSignals } from "../../../../src/loops/chat/pair/pair-signals.ts";
import { testApp } from "../../../helpers.ts";

it("defaults watch off, validates limits and excludes it from fixed presets", () => {
  expect(configSchema.parse({}).pairing.watch).toEqual({ enabled: false, afterMinutes: 5, afterToolCalls: 40,
    everyMinutes: 5, maxLooks: 4, budgetSeconds: 60, askOwner: false, channels: ["web", "lark-p2p"], members: false });
  for (const preset of ["off", "frugal", "steady"]) expect(configSchema.parse({ pairing: { preset, watch: { enabled: true } } }).pairing.watch.enabled).toBe(false);
  for (const bad of [{ afterMinutes: 1 }, { afterToolCalls: 0 }, { everyMinutes: 61 }, { maxLooks: 9 }, { budgetSeconds: 9 }, { channels: ["cli"] }])
    expect(pairWatchSchema.safeParse(bad).success).toBe(false);
});
it("watch switch saves infer custom, explicit custom stays custom and new presets win", () => {
  const base = configSchema.parse({ pairing: { preset: "steady" } });
  const next = configSchema.parse(settingsPatch(base, { pairing: { preset: "steady", watch: { enabled: true } } }));
  expect(next.pairing).toMatchObject({ preset: "custom", watch: { enabled: true }, scout: { enabled: true }, check: { enabled: true } });
  expect(configSchema.parse(settingsPatch(next, { pairing: { preset: "custom", watch: { enabled: false } } })).pairing.preset).toBe("custom");
  expect(configSchema.parse(settingsPatch(next, { pairing: { preset: "frugal", watch: { enabled: true } } })).pairing.watch.enabled).toBe(false);
  expect(configSchema.parse(settingsPatch(next, { pairing: { watch: { afterMinutes: 10 } } })).pairing.watch).toMatchObject({ enabled: true, afterMinutes: 10, maxLooks: 4 });
});
it("watch commands affect its switch and full presets turn it off", async () => {
  const app = await testApp(), thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const command = async (text: string) => runCommand(app, await getThread(app, thread.id), text, { text, channel: "web", userId: "owner" });
  try {
    await command("/pair 检查"); await command("/pair 盯着");
    expect(await command("/pair")).toContain("盯着：开");
    await command("/pair 盯着 关");
    expect((await getThread(app, thread.id)).settings.pairing).toMatchObject({ watch: { enabled: false }, check: { enabled: true } });
    for (const preset of ["稳", "省", "关"]) { await command("/pair 盯着"); await command(`/pair ${preset}`); expect((await getThread(app, thread.id)).settings.pairing?.watch?.enabled).toBe(false); }
  } finally { app.db.close(); }
});
it("signals normalize arguments, count distinct starts, track new sources and stale plans", () => {
  let at = 0; const p = progressSignals(() => at);
  p.event("plan", {});
  for (let i = 0; i < 4; i++) {
    p.input("search", i % 2 ? { limit: 5, query: " 项目  A " } : { query: "项目 A", limit: 5 });
    p.event("tool-call", { name: "search", phase: "start" });
    p.event("tool-call", { name: "search", phase: "end" });
  }
  expect(p.read().toolCalls).toBe(4); expect(p.read().signals[0]).toContain("4 次");
  for (let i = 0; i < 11; i++) { p.input("search", { query: `退款 ${i}` }); p.event("tool-call", { name: "search", phase: "start" }); p.event("tool-call", { name: "search", phase: "end" }); }
  expect(p.read().signals).toContain("最近 15 次工具调用没有打开新的出处");
  p.open(["src:rule"]); expect(p.read().signals).toEqual([]);
  for (let i = 0; i < 15; i++) { p.event("tool-call", { name: "read_source", phase: "start" }); p.open(["src:rule"]); p.event("tool-call", { name: "read_source", phase: "end" }); }
  expect(p.read().signals).toContain("最近 15 次工具调用没有打开新的出处");
  at = 300_000; expect(p.read().signals).toContain("计划已超过 5 分钟没有更新");
  p.event("plan", {}); expect(p.read().signals).not.toContain("计划已超过 5 分钟没有更新");
});
it("projection combines MCP and ACP without queries or timers and retains no raw inputs", async () => {
  const app = await testApp(), p = trackLiveProgress(app, "work", { signals: true, now: () => 0 });
  const prepare = vi.spyOn(app.db, "prepare"); vi.useFakeTimers(); const timers = vi.getTimerCount();
  try {
    const emit = (type: string, data: object) => app.emit({ type: "run-event", runId: "work", event: { type, data } } as never);
    noteLiveToolInput(app, "work", "read_source", { source: "private-value" });
    await emit("tool-call", { name: "read_source", phase: "start" });
    await emit("tool", { id: "one", title: "mcp__omem__read_source", status: "in_progress" });
    await emit("tool-call", { name: "read_source", phase: "end", ok: true });
    await emit("tool", { id: "one", title: "mcp__omem__read_source", status: "completed" });
    expect(p.read().toolCalls).toBe(1); expect(JSON.stringify(p.read())).not.toContain("private-value");
    expect(prepare).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(timers);
  } finally { p.close(); vi.useRealTimers(); prepare.mockRestore(); app.db.close(); }
});

it("uses arguments arriving in ACP tool updates without counting the call twice", () => {
  const progress = progressSignals(() => 0);
  for (let n = 1; n <= 3; n++) {
    const id = `tool-${n}`;
    progress.event("tool", { id, title: "search", status: "pending" });
    progress.event("tool", { id, title: "search", status: "in_progress", input: { query: "退款规则" } });
    progress.event("tool", { id, title: "search", status: "completed" });
  }
  expect(progress.read().toolCalls).toBe(3);
  expect(progress.read().signals[0]).toContain("连续调用了 3 次");
});
