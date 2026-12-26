import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createDigestJob, getDigestJob, inflightCount, recordDigestResults } from "../../../../src/context/memory/digest.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, one } from "../../../../src/core/db.ts";
import { zonedParts, zoneMidnight } from "../../../../src/core/util.ts";
import { askModel } from "../../../../src/kernel/agent/backends/oneshot.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, queueReason, registerHandler, startWorker, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

async function setup(home?: string) {
  const app = await testApp(home);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.timezone = "Asia/Tokyo";
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "codex-cli", command: process.execPath })];
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("一次性 Agent 调用默认不限，重开同一个库后仍按当天的发送次数拦截", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fake", stopReason: "end_turn" });
  let app = await setup();
  const ask = () => askModel(app, "核对项目 A", { task: "reply-outcome", userId: "owner" });
  try {
    expect(await ask()).toBe("完成");
    expect(await ask()).toBe("完成");
    expect(await all(app.db, "select outcome, sends from model_sends")).toEqual([{ outcome: "ok", sends: 2 }]);
    app.db.close();
    app = await setup(app.home);
    app.config.agents.capacity.lanes = { P3: { perDay: 2 } };
    expect(await ask()).toBeNull();
    expect(backend).toHaveBeenCalledTimes(2);
    expect(await all(app.db, "select site, lane, outcome, sends from model_sends order by outcome")).toEqual([
      { site: "oneoff", lane: "P3", outcome: "held", sends: 1 },
      { site: "oneoff", lane: "P3", outcome: "ok", sends: 2 },
    ]);
    // 拦下的那次没有花掉第三个名额。
    app.config.agents.capacity.lanes = { P3: { perDay: 3 } };
    expect(await ask()).toBe("完成");
    expect(backend).toHaveBeenCalledTimes(3);
  } finally { app.db.close(); }
});

it("第 4 次 P3 启动排到实例零点，P0 和 P2 照常运行，跨天后原运行继续", async () => {
  const app = await setup();
  const today = zonedParts(Date.now(), app.config.timezone).date;
  const midnight = zoneMidnight(today, app.config.timezone).getTime();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: midnight - 60_000 });
  // 存量整理要逐份交结果，没交的算没轮到、下一批再看。
  const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, _profile, { runId }) => {
    const batch = await getRun(app, runId!);
    if (batch.kind === "digest") await recordDigestResults(app, batch.id, (batch.input.sourceIds as string[]).map((source_id) => ({ source_id, result: "nothing" })));
    return { text: "完成", agent: "fake", stopReason: "end_turn" };
  });
  app.config.agents.capacity.lanes = { P3: { perDay: 3 } };
  app.config.agents.capacity.perModel = 1;
  const roles = { ask: "assistant", ingest: "ingest" } as const;
  for (const kind of ["ask", "ingest"] as const) {
    registerHandler(kind, async ({ run, signal }) => {
      await runRole(app, { runId: run.id, role: roles[kind], spaceId: "personal", task: run.title, signal });
    });
  }
  const enqueue = async (kind: keyof typeof roles) => (await createRun(app, {
    kind, title: "核对项目 A", userId: "owner", input: kind === "ask" ? { answer: true } : { answer: false, sourceIds: [] },
  })).id;
  try {
    for (let i = 1; i <= 4; i++) {
      const title = `项目 A 材料 ${i}`;
      await upsertSource(app, { spaceId: "personal", kind: "doc", uri: title, title, text: title });
    }
    const job = await createDigestJob(app, "owner", { mode: "digest", space: "personal", batch: 1 });
    await startWorker(app);
    let id = job.runId!;
    for (let i = 0; i < 3; i++) {
      expect((await waitForRun(app, id)).status).toBe("done");
      id = (await getDigestJob(app, job.id)).runId!;
    }
    await vi.waitFor(async () => {
      expect(await one(app.db, "select status, not_before, error from runs where id=?", id)).toEqual({
        status: "queued", not_before: new Date(midnight).toISOString(), error: null,
      });
    }, { timeout: 5000 });
    expect(await queueReason(app, await getRun(app, id))).toBe("这一档今天的模型请求到上限了，零点后继续");
    expect(await getDigestJob(app, job.id)).toMatchObject({ status: "active", done: 3, runId: id, body: { failures: 0 } });
    expect(await inflightCount(app, job.id)).toBe(1);
    expect(backend).toHaveBeenCalledTimes(3);
    expect(await all(app.db, "select outcome, sends from model_sends where lane='P3' order by outcome")).toEqual([
      { outcome: "held", sends: 1 }, { outcome: "ok", sends: 3 },
    ]);
    for (const kind of ["ask", "ingest"] as const) expect((await waitForRun(app, await enqueue(kind))).status).toBe("done");
    expect(await all(app.db, "select lane, sends from model_sends where outcome='ok' order by lane")).toEqual([
      { lane: "P0", sends: 1 }, { lane: "P2", sends: 1 }, { lane: "P3", sends: 3 },
    ]);
    vi.setSystemTime(midnight);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await waitForRun(app, id)).status).toBe("done");
    expect(await getDigestJob(app, job.id)).toMatchObject({ status: "done", done: 4 });
    expect(backend).toHaveBeenCalledTimes(6);
    expect(await all(app.db, "select lane, outcome, sends from model_sends where day=?", today)).toEqual([
      { lane: "P3", outcome: "ok", sends: 1 },
    ]);
  } finally {
    stopWorker();
    await setImmediate();
    app.db.close();
  }
});
