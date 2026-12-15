import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseBackgroundSessions } from "../../../../src/kernel/agent/session/background-sessions.ts";
import { promptTokens } from "../../../../src/kernel/agent/acp/updates.ts";
import { runRole, type RoleRunInput } from "../../../../src/kernel/agent/run/runner.ts";
import { addRunEvent, createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { latestUsage } from "../../../../src/loops/improve/evals/pairing.ts";
import { testApp } from "../../../helpers.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { await releaseBackgroundSessions(); for (const f of cleanups.splice(0)) await f(); });

async function setup(env: Record<string, string>) {
  const app = testApp();
  const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "background", FAKE_USAGE: "200,600", ...env } });
  app.config.agents.default = "fake";
  app.config.agents.profiles = [profile];
  const server = await startServer(app, { port: 0, quiet: true });
  cleanups.push(() => server.close());
  const invoke = async (extra: Partial<RoleRunInput> = {}) => {
    const runId = createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "测试材料整理" }).id;
    const result = await runRole(app, { role: "ingest", spaceId: "personal", task: "读取本轮材料", runId, reuseSession: true, onEvent: e => addRunEvent(app, runId, e.type, e), ...extra });
    return { runId, session: (JSON.parse(result.text) as { session: string }).session };
  };
  const usages = (runId: string) => runEvents(app, runId).filter(e => e.type === "usage").map(e => e.data as Record<string, unknown>);
  return { app, invoke, usages };
}

describe("token counts from ACP turns", () => {
  it("records each run's own turns from the prompt responses of a shared session, beside the context snapshots", async () => {
    // claude-agent-acp style: cache reads and writes apart from inputTokens.
    const { app, invoke, usages } = await setup({ FAKE_TOKENS: JSON.stringify([
      { inputTokens: 2, outputTokens: 4, cachedReadTokens: 11315, cachedWriteTokens: 12569, totalTokens: 23890 },
      { inputTokens: 2, outputTokens: 5, cachedReadTokens: 13092, cachedWriteTokens: 12659, totalTokens: 25758 },
    ]) });
    const first = await invoke();
    const second = await invoke({ task: "第二份材料" });
    expect(second.session).toBe(first.session);
    expect(latestUsage(app, first.runId).usage).toMatchObject({ input: 23886, output: 4, cached: 11315 });
    // The second run counts only its own turn, not the session's first one.
    expect(latestUsage(app, second.runId).usage).toMatchObject({ input: 25753, output: 5, cached: 13092 });
    // The context snapshots are still there for the progress bar, the last one before the token total.
    expect(usages(second.runId).filter(u => typeof u.used === "number").at(-1)).toMatchObject({ used: 600, size: 1000 });
    expect(usages(second.runId).at(-1)).not.toHaveProperty("used");
  }, 60000);

  it("records no tokens when the responses carry no usage", async () => {
    const { app, invoke, usages } = await setup({});
    const { runId } = await invoke();
    expect(usages(runId).map(u => u.used)).toEqual([200]);
    expect(latestUsage(app, runId).usage).toMatchObject({ reported: 0, missing: 1 });
  }, 60000);
});

describe("promptTokens", () => {
  // Responses seen from the adapters on this kind of machine (2026-12).
  it("adds cache reads and writes to the input when the total counts them apart", () => {
    // codex-acp
    expect(promptTokens({ totalTokens: 13554, inputTokens: 3949, cachedReadTokens: 9600, cachedWriteTokens: 0, outputTokens: 5, thoughtTokens: 0 }))
      .toEqual({ input: 13549, output: 5, cached: 9600 });
    // agy: thought tokens are not in the total, so they are taken as part of the output.
    expect(promptTokens({ inputTokens: 2292, outputTokens: 21, cachedReadTokens: 8601, cachedWriteTokens: 0, thoughtTokens: 18, totalTokens: 10914 }))
      .toEqual({ input: 10893, output: 21, cached: 8601 });
  });
  it("keeps the input as it is when it already holds the cache", () => {
    // traex: totalTokens = inputTokens + outputTokens
    expect(promptTokens({ totalTokens: 14400, inputTokens: 14394, outputTokens: 6, thoughtTokens: 0, cachedReadTokens: 14374, cachedWriteTokens: 17 }))
      .toEqual({ input: 14394, output: 6, cached: 14374 });
  });
  it("adds thought tokens the total counts apart, and leaves cached out when not reported", () => {
    expect(promptTokens({ inputTokens: 100, outputTokens: 10, thoughtTokens: 30, totalTokens: 140 })).toEqual({ input: 100, output: 40 });
  });
  it("is null without usage or whole counts", () => {
    expect(promptTokens(undefined)).toBeNull();
    expect(promptTokens(null)).toBeNull();
    expect(promptTokens({ inputTokens: 1.5, outputTokens: 1, totalTokens: 3 })).toBeNull();
  });
});
