import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createRun, getRun, INTERRUPT_GRACE_MS, runEvents, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";
import { one } from "../../../../src/core/db.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

// A restart under a process manager kills the agents before omem hears it is stopping.
describe("an agent process killed by a signal", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-kill-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "killed", restartHold: { enabled: false }, profiles: [fake("killed", { FAKE_MODE: "thread", FAKE_DIE: "signal" })] },
    sessions: { mergeMs: 0 },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await releaseAll();
    await server.close();
  });
  const turn = async () => {
    const t = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const said = await addMessage(app, t.id, "user", "核对退款规则", null, {});
    return createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "核对退款规则", input: { conversationId: t.id, messageIds: [said] }, lane: t.id });
  };
  const statuses = async (id: string) => (await runEvents(app, id)).filter((e) => e.type === "status").map((e) => String((e.data as { text?: string }).text));
  const died = (id: string) => vi.waitFor(async () => expect(await one(app.db, "select 1 from run_events where run_id = ? and data like '%我先看一下%'", id)).toBeTruthy(), { timeout: 30_000 });

  it("not stopping: after the wait it counts against the backend as before", async () => {
    const r = await turn();
    const done = await waitForRun(app, r.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("Agent 进程退出（null）");
    expect((await statuses(r.id)).some((t) => t.includes("刚出故障"))).toBe(true);
  }, 60_000);

  it("omem stops right after: the run stays for the next start, the backend is not blamed and nothing takes over", async () => {
    const r = await turn();
    await died(r.id);
    stopWorker();
    await new Promise((ok) => setTimeout(ok, INTERRUPT_GRACE_MS + 3000));
    expect((await getRun(app, r.id)).status).toBe("running");
    expect((await getRun(app, r.id)).ai?.profile).toBe("killed");
    expect((await statuses(r.id)).some((t) => t.includes("刚出故障") || t.includes("重试"))).toBe(false);
  }, 60_000);
});
