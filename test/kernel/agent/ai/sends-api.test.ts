import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { modelSendStats, recordModelSend } from "../../../../src/kernel/agent/ai/model-sends.ts";
import { testApp } from "../../../helpers.ts";

describe("GET /api/runs/sends", async () => {
  const app = await testApp();
  const url = "/api/runs/sends";
  const target = { provider: "demo", model: "small" };
  let server: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    app.config.timezone = "Asia/Tokyo";
    server = await startServer(app, { port: 0, quiet: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T15:00:00Z")); // Local midnight on the 20th.
    const turn = { ...target, site: "decision", task: "triage", at: Date.now() } as const;
    await recordModelSend(app, turn, "ok", { input: 5, output: 1 });
    await recordModelSend(app, turn, "ok", { input: 7, output: 2 });
    await recordModelSend(app, { ...turn, at: Date.now() - 1 }, "refused");
    await recordModelSend(app, { ...turn, site: "oneoff", at: Date.parse("2026-12-13T15:00:00Z") }, "ok", { input: 3, output: 4 });
    await recordModelSend(app, { ...turn, site: "oneoff", task: "embed", at: Date.parse("2026-12-13T14:59:59Z") }, "failed");
  });

  afterAll(async () => {
    vi.useRealTimers();
    await server.close();
    app.db.close();
  });

  it("groups sends by local day and sums the same task across sites over seven days", async () => {
    const { daily, bySite, byTask, byLane } = (await server.inject({ url })).json();
    expect(daily).toHaveLength(3);
    expect(daily).toEqual(expect.arrayContaining([
      { ...target, day: "2026-12-20", site: "decision", task: "triage", lane: "P1", outcome: "ok", sends: 2, tokens_in: 12, tokens_out: 3 },
      { ...target, day: "2026-12-19", site: "decision", task: "triage", lane: "P1", outcome: "refused", sends: 1, tokens_in: 0, tokens_out: 0 },
      { ...target, day: "2026-12-14", site: "oneoff", task: "triage", lane: "P1", outcome: "ok", sends: 1, tokens_in: 3, tokens_out: 4 },
    ]));
    expect(bySite).toHaveLength(2);
    expect(bySite).toEqual(expect.arrayContaining([
      { site: "decision", sends: 3, tokens_in: 12, tokens_out: 3 },
      { site: "oneoff", sends: 1, tokens_in: 3, tokens_out: 4 },
    ]));
    expect(byTask).toEqual([{ task: "triage", label: "有人找你分诊", lane: "P1", sends: 4, tokens_in: 15, tokens_out: 7 }]);
    expect(byLane).toEqual([{ lane: "P1", sends: 4, tokens_in: 15, tokens_out: 7, perDay: null, held: 0 }]);
  });

  it("applies the day range to rows and totals and accepts up to 90 days", async () => {
    const today = (await server.inject({ url: url + "?days=1" })).json();
    expect(today.daily).toHaveLength(1);
    expect(today.bySite).toEqual([{ site: "decision", sends: 2, tokens_in: 12, tokens_out: 3 }]);
    expect(today.byTask).toEqual([{ task: "triage", label: "有人找你分诊", lane: "P1", sends: 2, tokens_in: 12, tokens_out: 3 }]);
    expect((await server.inject({ url: url + "?days=90" })).json().daily).toHaveLength(4);
    expect((await server.inject({ url: url + "?days=91" })).statusCode).toBe(400);
  });

  it("admits members like the model filter and withholds instance-wide totals", async () => {
    const member = await createUser(app, { id: "member-a", name: "小王" });
    const headers = { authorization: "Bearer " + await createApiToken(app, member.id, "test") };
    const filters = await server.inject({ url: "/api/runs/ais", headers });
    const sends = await server.inject({ url, headers });
    expect(filters.statusCode).toBe(200);
    expect(sends.statusCode).toBe(filters.statusCode);
    expect(sends.json()).toEqual({ daily: [], bySite: [], byTask: [], byLane: [] });
  });
});

it("按发送时的通道汇总，未登记任务和向量调用都记空通道", async () => {
  const app = await testApp();
  try {
    const target = { provider: "demo", model: "small", at: Date.now() };
    await recordModelSend(app, { ...target, site: "agent", task: "ingest:ingest" }, "ok", { input: 8, output: 3 });
    await recordModelSend(app, { ...target, site: "oneoff", task: "unknown" }, "failed", { input: 2 });
    await recordModelSend(app, { ...target, site: "oneoff", task: "embed" }, "ok", { input: 5 });
    const { daily, byLane, byTask } = await modelSendStats(app, 1);
    expect(daily.map(r => [r.task, r.lane])).toEqual([["ingest:ingest", "P2"], ["embed", ""], ["unknown", ""]]);
    expect(byLane).toEqual([
      { lane: "P2", sends: 1, tokens_in: 8, tokens_out: 3, perDay: null, held: 0 },
      { lane: "", sends: 2, tokens_in: 7, tokens_out: 0, perDay: null, held: 0 },
    ]);
    expect(byTask).toContainEqual({ task: "unknown", label: "unknown", lane: "", sends: 1, tokens_in: 2, tokens_out: 0 });
  } finally { app.db.close(); }
});

it("按通道列出今天的上限和所选天数内拦下的次数，各项发送小计都只算发出的请求", async () => {
  const app = await testApp();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    app.config.timezone = "UTC";
    app.config.agents.capacity.lanes = { P2: { perDay: 1 }, P3: { perDay: 2 } };
    const turn = { site: "decision", provider: "demo", model: "small", task: "heartbeat", at: Date.now() } as const;
    await recordModelSend(app, turn, "refused");
    await recordModelSend(app, turn, "held");
    await recordModelSend(app, { ...turn, at: turn.at - 86_400_000 }, "held");
    await recordModelSend(app, { ...turn, site: "agent", task: "digest:distiller" }, "held");
    const { daily, byLane, byTask, bySite } = await modelSendStats(app, 2);
    expect(daily.filter(r => r.outcome === "held")).toHaveLength(3);
    expect(byLane).toEqual(expect.arrayContaining([
      { lane: "P2", sends: 1, tokens_in: 0, tokens_out: 0, perDay: 1, held: 2 },
      { lane: "P3", sends: 0, tokens_in: 0, tokens_out: 0, perDay: 2, held: 1 },
    ]));
    expect(byTask).toMatchObject([{ task: "heartbeat", sends: 1 }]);
    expect(bySite).toMatchObject([{ site: "decision", sends: 1 }]);
    expect((await modelSendStats(app, 1)).byLane.find(r => r.lane === "P2")?.held).toBe(1);
  } finally {
    vi.useRealTimers();
    app.db.close();
  }
});
