import { getEventListeners } from "node:events";
import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all } from "../../../../src/core/db.ts";
import { acquire } from "../../../../src/kernel/agent/backends/capacity.ts";
import { acpCatalog } from "../../../../src/kernel/agent/backends/catalog.ts";
import { askModel } from "../../../../src/kernel/agent/backends/oneshot.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseBackgroundSessions } from "../../../../src/kernel/agent/session/background-sessions.ts";
import { testApp } from "../../../helpers.ts";

const backend = { id: "fake", name: "测试后端", command: "fake-acp-agent", promptUsage: "turn" as const };
let app: Awaited<ReturnType<typeof testApp>>;
async function setup() {
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  acpCatalog.push(backend);
  const profile = agentProfileSchema.parse({
    id: backend.id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
    env: { FAKE_MODE: "echo", FAKE_LEGACY: "1", FAKE_USAGE: "120", FAKE_TOKENS: JSON.stringify({ inputTokens: 18, outputTokens: 3, totalTokens: 21 }) },
  });
  app.config.agents.default = profile.id;
  app.config.agents.profiles = [profile];
  return profile;
}

afterEach(async () => {
  await releaseBackgroundSessions(app);
  acpCatalog.splice(acpCatalog.indexOf(backend), 1);
  app.db.close();
});

it("counts a general model call without creating a run", async () => {
  await setup();
  const controller = new AbortController();
  const ask = () => askModel(app, "项目 A", { task: "triage", userId: "owner", signal: controller.signal });
  expect(await ask()).toContain("项目 A");
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  controller.abort();
  expect(await ask()).toBeNull();
  expect(await all(app.db, "select id from runs")).toEqual([]);
  expect(await all(app.db, "select site, task, provider, model, outcome, sends, tokens_in, tokens_out from model_sends")).toEqual([
    { site: "oneoff", task: "triage", provider: "fake", model: "m1", outcome: "ok", sends: 1, tokens_in: 18, tokens_out: 3 },
  ]);
}, 60_000);

it("counts two background turns sharing one session with only their reported tokens", async () => {
  await setup();
  const runId = (await createRun(app, { userId: "owner", kind: "ingest", title: "项目 A" })).id;
  const turn = () => runRole(app, { runId, role: "ingest", spaceId: "personal", task: "阅读材料", reuseSession: true });
  const first = await turn();
  expect((await turn()).sessionId).toBe(first.sessionId);
  expect(await all(app.db, "select * from model_sends")).toEqual([
    expect.objectContaining({ site: "agent", task: "ingest:ingest", provider: "fake", model: "m1", outcome: "ok", sends: 2, tokens_in: 36, tokens_out: 6 }),
  ]);
}, 60_000);

it("records each backend used by one answer, including the refusal before failover", async () => {
  const profile = await setup();
  app.config.agents.profiles.push({ ...profile, id: "spare", env: { FAKE_MODE: "echo" } });
  app.config.agents.fallback = [{ profile: "spare" }];
  profile.env.FAKE_QUOTA = "1";
  const runId = (await createRun(app, { userId: "owner", kind: "ask", title: "项目 A", input: { answer: true } })).id;
  await runRole(app, { runId, role: "assistant", spaceId: "personal", task: "说明进展" });
  expect(await all(app.db, "select task, provider, model, outcome, sends, tokens_in, tokens_out from model_sends where site = 'agent' order by provider")).toEqual([
    { task: "ask", provider: "fake", model: "", outcome: "refused", sends: 1, tokens_in: 0, tokens_out: 0 },
    { task: "ask", provider: "spare", model: "", outcome: "ok", sends: 1, tokens_in: 0, tokens_out: 0 },
  ]);
}, 60_000);

it("does not count an expired wait for an agent slot", async () => {
  const profile = await setup();
  app.config.agents.capacity.perModel = 1;
  const slot = await acquire(app, [profile], { runId: null });
  try {
    const runId = (await createRun(app, { userId: "owner", kind: "ingest", title: "项目 A" })).id;
    await expect(runRole(app, { runId, role: "ingest", spaceId: "personal", task: "阅读材料", queueUntil: Date.now() })).rejects.toThrow("等待模型空位超时");
    expect(await all(app.db, "select * from model_sends")).toEqual([]);
  } finally {
    slot.release();
  }
}, 60_000);
