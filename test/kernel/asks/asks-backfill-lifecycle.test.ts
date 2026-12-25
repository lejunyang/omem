import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { one, run } from "../../../src/core/db.ts";
import { acquire } from "../../../src/kernel/agent/backends/capacity.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { cancelRun, isStopping, ResumeRunAt, stopWorker, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { backfillAsks, planAsksBackfill, scheduleAsksBackfill } from "../../../src/context/search/asks/asks-backfill.ts";

// stopWorker changes module state; keep its case last in this isolated file.
describe.sequential("backfill attempts across scheduling and service shutdown", () => {
  it("keeps targets after two strict-policy requeues followed by cancellation (real runRole)", async () => {
    const app = await testApp();
    const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } });
    app.config.agents.profiles = [profile];
    app.config.agents.default = profile.id;
    app.config.agents.roles["asks-writer"] = profile.id;
    app.config.agents.groups = [{ id: "cheap", name: "经济", items: [{ profile: profile.id }] }];
    app.config.agents.policy = policySchema.parse({ classes: { routine: { use: ["cheap"], strict: true } } });
    app.config.agents.capacity.perModel = 1;
    const slot = await acquire(app, [profile], { runId: null });
    try {
      await remember(app, { spaceId: "personal", kind: "experience", content: "核对协议", createdBy: "user" });
      await writePage(app, "personal", "guide", { meta: { title: "服务协议" }, body: "检查声明" }, { commit: false });
      const expected = await planAsksBackfill(app);
      const job = (await scheduleAsksBackfill(app))[0];
      const ctx = { app, run: job, signal: new AbortController().signal, event: vi.fn() } as unknown as RunContext;
      for (let i = 0; i < 2; i++) {
        await expect(backfillAsks(ctx)).rejects.toBeInstanceOf(ResumeRunAt);
        for (const target of job.input.targets as string[]) {
          expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:${target}`))!.value))
            .toEqual({ runId: job.id });
        }
        expect(await planAsksBackfill(app)).toEqual([]);
      }
      expect(ctx.signal.aborted).toBe(false);
      expect((await cancelRun(app, job.id)).status).toBe("cancelled");
      expect(await planAsksBackfill(app)).toEqual(expected);
    } finally {
      slot.release();
      app.db.close();
    }
  });

  it("preserves attempts when a started model fails after stopWorker without an aborted signal", async () => {
    const app = await testApp();
    const memory = await remember(app, { spaceId: "personal", kind: "experience", content: "核对协议", createdBy: "user" });
    const key = `asks_backfill:mem:${memory.id}`;
    await run(app.db, "insert into kv(key,value) values(?,?)", key, JSON.stringify({ attempts: 1 }));
    const job = (await scheduleAsksBackfill(app))[0];
    const ctx = { app, run: job, signal: new AbortController().signal, event: vi.fn() } as unknown as RunContext;
    const role = vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, input) => {
      input.onEvent?.({ type: "session", sessionId: "test-session", resumed: false });
      stopWorker();
      throw new Error("ACP connection closed");
    });
    try {
      await expect(backfillAsks(ctx)).rejects.toThrow("ACP connection closed");
      expect(isStopping()).toBe(true);
      expect(ctx.signal.aborted).toBe(false);
      expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", key))!.value))
        .toEqual({ attempts: 1, runId: job.id });
    } finally {
      role.mockRestore();
      app.db.close();
    }
  });
});
