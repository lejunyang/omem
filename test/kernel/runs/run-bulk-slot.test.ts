import { expect, it } from "vitest";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { tooFull } from "../../../src/kernel/agent/session/background-sessions.ts";
import { addRunEvent } from "../../../src/kernel/agent/run/runs.ts";
import { toolLatency } from "../../../src/kernel/peers/peer-exec.ts";
import { testApp } from "../../helpers.ts";

it("gives the bulk digest one slot of its own, so new material and the heartbeat never wait behind it", async () => {
  const app = await testApp();
  app.config.concurrency = 1;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  registerHandler("digest", async () => { await gate; });
  registerHandler("triage", async () => { await gate; });
  registerHandler("ingest", async () => {});
  registerHandler("heartbeat", async () => {});
  const digests = [await createRun(app, { userId: "owner", kind: "digest", title: "整理第 1 批" }), await createRun(app, { userId: "owner", kind: "digest", title: "整理第 2 批" }), await createRun(app, { userId: "owner", kind: "triage", title: "分级" })];
  const ingest = await createRun(app, { userId: "owner", kind: "ingest", title: "新材料" });
  const heartbeat = await createRun(app, { userId: "owner", kind: "heartbeat", title: "巡检" });
  await startWorker(app);
  try {
    expect((await getRun(app, digests[0].id)).status).toBe("running");
    expect((await getRun(app, digests[1].id)).status).toBe("queued");
    expect(await queueReason(app, await getRun(app, digests[1].id))).toMatch(/等存量整理空位：同时最多 1 个，正在运行 1 个/);
    // Background work goes ahead in its own slot.
    expect((await waitForRun(app, ingest.id)).status).toBe("done");
    expect((await waitForRun(app, heartbeat.id)).status).toBe("done");
    expect((await getRun(app, digests[2].id)).status).toBe("queued");
  } finally {
    release();
  }
  for (const d of digests) expect((await waitForRun(app, d.id)).status).toBe("done");
});

it("rotates a reused background session past the ratio or the absolute token limit", () => {
  const config = { maxContextRatio: 0.6, maxContextTokens: 120_000 };
  expect(tooFull({ used: 100_000, size: 200_000 }, config)).toBe(false);
  expect(tooFull({ used: 130_000, size: 200_000 }, config)).toBe(true);
  expect(tooFull({ used: 300_000, size: 1_000_000 }, config)).toBe(true);
  expect(tooFull({ used: 300_000, size: 1_000_000 }, { ...config, maxContextTokens: 0 })).toBe(false);
});

it("reports tool-call p90 with a warning above 30 seconds", async () => {
  const app = await testApp();
  const r = await createRun(app, { userId: "owner", kind: "ingest", title: "整理" });
  for (let i = 0; i < 10; i++) await addRunEvent(app, r.id, "tool", { id: `t${i}`, title: "mcp__omem__search", status: "completed", ms: i < 8 ? 1000 : 45_000 });
  for (let i = 0; i < 5; i++) await addRunEvent(app, r.id, "tool", { id: `s${i}`, title: "Read file", status: "completed", ms: 200 });
  await addRunEvent(app, r.id, "tool", { id: "p", title: "pending", status: "pending" });
  const t = await toolLatency(app);
  expect(t).toMatchObject({ n: 15, maxMs: 45_000 });
  expect(t.p90Ms).toBe(45_000);
  expect(t.warning).toMatch(/p90 是 45 秒/);
  expect(t.slowest[0]).toMatchObject({ tool: "search", n: 10, p90Ms: 45_000 });
  for (let i = 0; i < 10; i++) await addRunEvent(app, r.id, "tool-call", { name: "search", phase: "end", ms: i < 8 ? 1000 : 46_000, ok: true });
  const traced = await toolLatency(app);
  expect(traced).toMatchObject({ n: 15, maxMs: 46_000 });
  expect(traced.slowest[0]).toMatchObject({ tool: "search", n: 10 });
});
