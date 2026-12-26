import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { watchAI } from "../../../../src/loops/chat/pair/pair-watch-ai.ts";
import { acquire, markOutOfQuota, clearOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { openPairRecord, closePairRecord, bindPairReader, prunePairNotes } from "../../../../src/loops/chat/pair/pair-notes.ts";
import { loadRole } from "../../../../src/kernel/agent/run/runner.ts";
import { pairLookSchema, pairLooks } from "../../../../src/loops/chat/pair/pair-looks.ts";
import { createRun, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { expandTools } from "../../../../src/agents/tool-help.ts";
import { runClass } from "../../../../src/kernel/agent/run/run-classes.ts";
import { run } from "../../../../src/core/db.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => apps.splice(0).forEach(a => a.db.close()));
async function fixture() {
  const app = await testApp(); apps.push(app);
  const first = agentProfileSchema.parse({ id: "first", transport: "acp", command: process.execPath, model: "gpt-6.1-sol", effort: "high" });
  const other = agentProfileSchema.parse({ id: "other", transport: "acp", command: process.execPath, model: "claude-opus", effort: "high" });
  const weak = agentProfileSchema.parse({ id: "weak", transport: "acp", command: process.execPath, model: "qwen-lite", effort: "low" });
  app.config.agents.profiles = [first, other, weak]; app.config.agents.default = first.id;
  app.config.agents.groups = app.config.agents.groups.map(g => ({ ...g, items: g.id === "strong" ? [first, other].map(p => ({ profile: p.id, model: p.model, effort: p.effort })) : g.id === "cheap" ? [{ profile: weak.id, model: weak.model, effort: weak.effort }] : [] }));
  return { app, first, other, weak, worker: { profile: first.id, model: first.model, effort: first.effort } };
}
it("auto chooses a different maker of equal tier; named roles and class rules take priority", async () => {
  const { app, worker, first, other, weak } = await fixture();
  expect(await watchAI(app, worker, "owner")).toMatchObject({ profile: { id: other.id } });
  app.config.agents.roles["pair-watcher"] = first.id;
  expect(await watchAI(app, worker, "owner")).toMatchObject({ profile: { id: first.id } });
  app.config.agents.roles["pair-watcher"] = weak.id;
  expect(await watchAI(app, worker, "owner")).toMatchObject({ skip: "no-ai" });
  delete app.config.agents.roles["pair-watcher"];
  app.config.agents.roleGroups["pair-watcher"] = "strong";
  app.config.agents.groups.find(g => g.id === "strong")!.items.forEach(i => { i.quota = "ok"; });
  expect(await watchAI(app, worker, "owner")).toMatchObject({ skip: "quota" });
  delete app.config.agents.roleGroups["pair-watcher"];
  app.config.agents.policy.classes.pair = { use: [`ai:${first.id} · ${first.model} · high`], deny: [], strict: true, order: "fixed", said: [] };
  expect(await watchAI(app, worker, "owner")).toMatchObject({ profile: { id: first.id } });
}, 60_000);
it("skips capacity without joining a queue and treats quota pressure separately", async () => {
  const { app, worker, first } = await fixture();
  app.config.agents.roles["pair-watcher"] = first.id; app.config.agents.capacity.perModel = 1;
  const held = await acquire(app, [first], { runId: null });
  try {
    expect(await watchAI(app, worker, "owner")).toMatchObject({ skip: "capacity" });
    vi.useFakeTimers(); const count = vi.getTimerCount();
    await expect(acquire(app, [first], { runId: null, noWait: true })).rejects.toThrow("跳过");
    expect(vi.getTimerCount()).toBe(count);
  } finally { vi.useRealTimers(); held.release(); }
  await markOutOfQuota(app, first, "usage limit", new Date(), new Date(Date.now() + 3600_000));
  expect(await watchAI(app, worker, "owner")).toMatchObject({ skip: "quota" });
  await clearOutOfQuota(app, first.id);
});
it("watcher is read-only, role-only and requires a concrete suggestion and decision options", async () => {
  const { app } = await fixture();
  expect(runClass("pair-watch", "pair-watcher")).toBe("pair");
  expect(loadRole("pair-watcher", app)).toMatchObject({ writes: false });
  expect(expandTools(["group:pair"])).not.toContain("pair_look");
  expect(pairLookSchema.safeParse({ verdict: "ok", text: "正常" }).success).toBe(true);
  expect(pairLookSchema.safeParse({ verdict: "nudge", text: "请注意质量" }).success).toBe(false);
  expect(pairLookSchema.safeParse({ verdict: "ask-owner", text: "定方向", suggestion: "读原文", basis: "已命中" }).success).toBe(false);
  const work = await createRun(app, { userId: "owner", kind: "ask", title: "提问" }), child = await createRun(app, { userId: await runUser(app, work.id), kind: "pair-watch", title: "看", parentId: work.id });
  const rec = openPairRecord(app, { runId: work.id, scoutRunId: work.id, conversationId: "thread", userId: "owner", spaceId: "personal", spaces: ["personal"], maxNotes: 0, watchSignals: true });
  bindPairReader(app, rec, child.id); rec.look = async () => "已交";
  const ctx = { app, runId: child.id, role: "pair-watcher", userId: "owner", actor: "agent" as const, spaceId: "personal", spaces: ["personal"], tools: new Set(["pair_progress", "pair_look"]) };
  try {
    expect((await callTool(ctx, "pair_look", { verdict: "ok", text: "正常" })).text).toBe("已交");
    expect((await callTool({ ...ctx, role: "pair-checker" }, "pair_look", { verdict: "ok", text: "正常" })).isError).toBe(true);
    expect((await callTool({ ...ctx, userId: "member" }, "pair_progress", {})).isError).toBe(true);
    await run(app.db, "insert into pair_looks(id,at,run_id,look_no,conversation_id,elapsed_ms,tool_calls,signals) values(?,?,?,?,?,?,?,?)",
      "look", new Date(Date.now() - 91 * 86400_000).toISOString(), work.id, 1, "thread", 300_000, 40, "[]");
    await prunePairNotes(app); expect(await pairLooks(app, work.id)).toEqual([]);
  } finally { closePairRecord(app, rec); }
});
