import { dbLater } from "../../../../src/core/db.ts";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { releaseBackgroundSessions } from "../../../../src/kernel/agent/session/background-sessions.ts";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
import { promptTokens, promptUsageReader } from "../../../../src/kernel/agent/acp/updates.ts";
import { acpCatalog } from "../../../../src/kernel/agent/backends/catalog.ts";
import { runRole, type RoleRunInput } from "../../../../src/kernel/agent/run/runner.ts";
import { addRunEvent, createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { latestUsage } from "../../../../src/loops/improve/evals/pairing.ts";
import { testApp, rested } from "../../../helpers.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { await releaseBackgroundSessions(); for (const f of cleanups.splice(0)) await f(); });

/** The fake agent as a catalog backend whose prompt usage counts `kind` (catalog.ts promptUsage). */
function counts(kind: "turn" | "session") {
  const entry = { id: "fake", name: "假 Agent", command: "fake-acp-agent", promptUsage: kind };
  acpCatalog.push(entry);
  cleanups.push(() => acpCatalog.splice(acpCatalog.indexOf(entry), 1));
}

const fakeProfile = (env: Record<string, string>) =>
  agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

async function setup(env: Record<string, string>) {
  const app = await testApp();
  const profile = fakeProfile({ FAKE_MODE: "background", FAKE_USAGE: "200,600", ...env });
  app.config.agents.default = "fake";
  app.config.agents.profiles = [profile];
  const server = await startServer(app, { port: 0, quiet: true });
  cleanups.push(() => server.close());
  const invoke = async (extra: Partial<RoleRunInput> = {}) => {
    const runId = (await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "测试材料整理" })).id;
    const result = await runRole(app, { role: "ingest", spaceId: "personal", task: "读取本轮材料", runId, reuseSession: true, onEvent: e => dbLater(() => addRunEvent(app, runId, e.type, e)), ...extra });
    return { runId, session: (JSON.parse(result.text) as { session: string }).session };
  };
  const usages = async (runId: string) => (await runEvents(app, runId)).filter(e => e.type === "usage").map(e => e.data as Record<string, unknown>);
  return { app, invoke, usages };
}

describe("token counts from ACP turns", () => {
  it("records each run's own turns from the prompt responses of a shared session, beside the context snapshots", async () => {
    // claude-agent-acp style: cache reads and writes apart from inputTokens.
    counts("turn");
    const { app, invoke, usages } = await setup({ FAKE_TOKENS: JSON.stringify([
      { inputTokens: 2, outputTokens: 4, cachedReadTokens: 11315, cachedWriteTokens: 12569, totalTokens: 23890 },
      { inputTokens: 2, outputTokens: 5, cachedReadTokens: 13092, cachedWriteTokens: 12659, totalTokens: 25758 },
    ]) });
    const first = await invoke();
    const second = await invoke({ task: "第二份材料" });
    expect(second.session).toBe(first.session);
    expect((await runEvents(app, second.runId)).filter(e => e.type === "session").map(e => e.data))
      .toMatchObject([{ sessionId: first.session, resumed: true }]);
    expect((await latestUsage(app, first.runId)).usage).toMatchObject({ input: 23886, output: 4, cached: 11315 });
    // The second run counts only its own turn, not the session's first one.
    expect((await latestUsage(app, second.runId)).usage).toMatchObject({ input: 25753, output: 5, cached: 13092 });
    // The context snapshots are still there for the progress bar, the last one before the token total.
    expect((await usages(second.runId)).filter(u => typeof u.used === "number").at(-1)).toMatchObject({ used: 600, size: 1000 });
    expect((await usages(second.runId)).at(-1)).not.toHaveProperty("used");
  }, 60000);

  it("takes what grew since the previous response from an agent that counts the whole session", async () => {
    counts("session");
    const { app, invoke } = await setup({ FAKE_TOKENS: JSON.stringify([
      { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      { inputTokens: 180, outputTokens: 20, totalTokens: 200 },
    ]) });
    const first = await invoke();
    const second = await invoke({ task: "第二份材料" });
    expect(second.session).toBe(first.session);
    expect((await latestUsage(app, first.runId)).usage).toMatchObject({ input: 100, output: 10 });
    // The session's first prompt belongs to the first run.
    expect((await latestUsage(app, second.runId)).usage).toMatchObject({ input: 80, output: 10 });
  }, 60000);

  it("adds up a run's refused-and-continued prompts by what each one grew", async () => {
    counts("session");
    const app = await testApp();
    const profile = fakeProfile({ FAKE_MODE: "permission", FAKE_ABORT_ON_REJECT: "1", FAKE_TOKENS: JSON.stringify([
      { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      { inputTokens: 180, outputTokens: 20, totalTokens: 200 },
    ]) });
    const handle = await openAcp(profile, { app, allowWrites: false, cwd: app.home });
    cleanups.push(() => { handle.close(); app.db.close(); });
    const runId = (await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "测试材料整理" })).id;
    const options = [{ kind: "allow_once", optionId: "yes", name: "yes" }, { kind: "reject_once", optionId: "no", name: "no" }];
    const tokens: unknown[] = [];
    const edit = await handle.prompt(JSON.stringify({ toolCall: { toolCallId: "edit", kind: "edit", title: "改文件" }, options }),
      e => dbLater(async () => { if (e.type === "tokens") tokens.push(e); await addRunEvent(app, runId, e.type, e); }));
    // The refusal ended the first prompt; omem sent the turn on in the same session.
    expect(JSON.parse(edit.text)).toHaveProperty("continued");
    await rested();
    expect(tokens).toEqual([{ type: "tokens", input: 100, output: 10 }, { type: "tokens", input: 80, output: 10 }]);
    expect((await latestUsage(app, runId)).usage).toMatchObject({ input: 180, output: 20 });
  }, 60000);

  it("records no tokens from an agent whose usage is not known to count one prompt or the session", async () => {
    const { app, invoke } = await setup({ FAKE_TOKENS: JSON.stringify({ inputTokens: 100, outputTokens: 10, totalTokens: 110 }) });
    const { runId } = await invoke();
    expect((await latestUsage(app, runId)).usage).toMatchObject({ reported: 0, missing: 1 });
  }, 60000);

  it("records no tokens when the responses carry no usage", async () => {
    counts("turn");
    const { app, invoke, usages } = await setup({});
    const { runId } = await invoke();
    expect((await usages(runId)).map(u => u.used)).toEqual([200]);
    expect((await latestUsage(app, runId)).usage).toMatchObject({ reported: 0, missing: 1 });
  }, 60000);
});

it.each(["cumulative", "missing", "failed", "normal"])("核对恢复会话后的第一轮用量 %s", async mode => {
  counts("turn");
  const app = await testApp();
  const session = "00000000-0000-4000-8000-000000000001";
  const dir = resolve(app.home, "sessions");
  mkdirSync(dir, { recursive: true });
  const profile = fakeProfile({ FAKE_MODE: "echo", FAKE_USAGE_FILE: resolve(dir, "rollout-date-" + session + ".jsonl"),
    ...(mode === "failed" ? { FAKE_USAGE_FAIL: "1" } : {}),
    ...(mode === "cumulative" || mode === "normal" ? { FAKE_TOKENS: JSON.stringify(mode === "normal"
      ? { inputTokens: 31, outputTokens: 4 } : { inputTokens: 70, outputTokens: 7, cachedReadTokens: 35, totalTokens: 77 }) } : {}) });
  profile.sessionHistory = { format: "codex-rollout", root: app.home };
  const handle = await openAcp(profile, { app, cwd: app.home, resumeSessionId: session });
  cleanups.push(() => { handle.close(); app.db.close(); });
  const tokens: unknown[] = [];
  const response = handle.prompt("测试", e => { if (e.type === "tokens") tokens.push(e); });
  if (mode === "failed") await expect(response).rejects.toThrow();
  else await response;
  expect(tokens).toEqual([mode === "normal" ? { type: "tokens", input: 31, output: 4 }
    : { type: "tokens", input: 20, output: 2, cached: 10, source: "rollout" }]);
}, 60000);

describe("promptUsageReader", () => {
  const u = (inputTokens: number, outputTokens: number, more: Record<string, number> = {}) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, ...more });
  it("subtracts the previous total of a session that counts the whole session", () => {
    const read = promptUsageReader("session", true);
    expect(read(u(100, 10, { cachedReadTokens: 40 }))).toEqual({ input: 100, output: 10, cached: 40 });
    expect(read(u(180, 20, { cachedReadTokens: 90 }))).toEqual({ input: 80, output: 10, cached: 50 });
  });
  it("does not charge a later prompt for an intervening prompt with missing usage", () => {
    const read = promptUsageReader("session", true);
    read(u(100, 10));
    expect(read(undefined)).toBeNull();
    expect(read(u(180, 20))).toBeNull();
    expect(read(u(200, 21))).toEqual({ input: 20, output: 1 });
  });
  it("has nothing to subtract from for the first response of a session it did not start", () => {
    const read = promptUsageReader("session", false);
    expect(read(u(500, 50))).toBeNull();
    expect(read(u(580, 60))).toEqual({ input: 80, output: 10 });
  });
  it("gives none when a count went back, and goes on from there", () => {
    const read = promptUsageReader("session", true);
    read(u(500, 50));
    expect(read(u(30, 5))).toBeNull();
    expect(read(u(70, 9))).toEqual({ input: 40, output: 4 });
  });
  it("takes each response as it is when it counts one prompt, and none when not known", () => {
    const turn = promptUsageReader("turn", false);
    expect(turn(u(100, 10))).toEqual({ input: 100, output: 10 });
    expect(turn(u(100, 10))).toEqual({ input: 100, output: 10 });
    expect(promptUsageReader(undefined, true)(u(100, 10))).toBeNull();
  });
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

it("总数只另计思考时不把已经包含在输入里的缓存再加一遍", () => {
  expect(promptTokens({ inputTokens: 100, outputTokens: 12, cachedReadTokens: 10, thoughtTokens: 30, totalTokens: 142 }))
    .toEqual({ input: 100, output: 42, cached: 10 });
});
