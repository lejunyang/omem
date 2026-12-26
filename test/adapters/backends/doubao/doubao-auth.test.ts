import { afterEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { createUser, OWNER } from "../../../../src/core/users.ts";
import { storeConnection, closeVault } from "../../../../src/kernel/identity/vault.ts";
import { setFeatureOff } from "../../../../src/kernel/identity/connections/connections.ts";
import { DOUBAO_SCOPES, saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { doubaoRunCredential, doubaoTokenSource } from "../../../../src/adapters/backends/doubao/doubao-auth.ts";
import { backendEligibilityReason, doubaoAllowedClasses } from "../../../../src/kernel/agent/backends/backend-eligibility.ts";
import { backendAvailable } from "../../../../src/kernel/agent/backends/availability.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { agentSpecSchema } from "../../../../src/kernel/agent/prompt/specs.ts";
import { candidateProfiles, chooseAI } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { policyBackends, policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { askModel } from "../../../../src/kernel/agent/backends/oneshot.ts";
import { confirmProbe, probeCloud } from "../../../../src/kernel/agent/backends/cloud-probe.ts";
import { parseAiCommand } from "../../../../src/kernel/agent/backends/ai-command.ts";
import { doubleAI } from "../../../../src/loops/chat/pair/pair-double-ai.ts";
import { watchAI } from "../../../../src/loops/chat/pair/pair-watch-ai.ts";
import { fakeCloudReceipt } from "../../../fake-cloud-probe.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../../src/core/db.ts";
import { recoverSessionCleanup } from "../../../../src/kernel/agent/session/session-cleanup.ts";
import { probeProfile, saveProbe } from "../../../../src/loops/improve/probe.ts";
import { validateExecution } from "../../../../src/kernel/agent/execution.ts";

const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
const local = agentProfileSchema.parse({ id: "local", transport: "acp", command: process.execPath });
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const setup = async () => { const app = await testApp(); apps.push(app); testLarkConfig(app).appId = "demo"; app.config.agents.doubao.project = ""; return app; };
const connect = (app: Awaited<ReturnType<typeof testApp>>, userId: string, token = "member-token") => storeConnection(app, { userId, provider: "lark", accountId: userId, accountName: "用户 A", scopes: DOUBAO_SCOPES, accessToken: token, expiresIn: 7200 });
const ownerToken = (app: Awaited<ReturnType<typeof testApp>>) => saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
afterEach(() => { vi.restoreAllMocks(); setDoubaoFetchForTests(null); for (const app of apps.splice(0)) { closeVault(app.home); app.db.close(); } });

it("members use only their own enabled grant, and guests have none", async () => {
  const app = await setup();
  await createUser(app, { id: "user-a", name: "用户 A" });
  await createUser(app, { id: "user-b", name: "用户 B" });
  ownerToken(app);
  expect(await doubaoRunCredential(app, "user-a", cloud)).toBeNull();
  await connect(app, "user-a");
  expect(await doubaoRunCredential(app, "user-a", cloud)).toMatchObject({ token: "member-token", userId: "user-a" });
  expect(await doubaoRunCredential(app, "user-b", cloud)).toBeNull();
  expect(await doubaoRunCredential(app, "guest:one", cloud)).toBeNull();
  await setFeatureOff(app, "user-a", "lark", "doubao", true);
  expect(await doubaoRunCredential(app, "user-a", cloud)).toBeNull();
});

it("owner prefers the separate Doubao login over their Feishu connection", async () => {
  const app = await setup();
  await connect(app, OWNER, "owner-connection");
  expect(await doubaoRunCredential(app, OWNER, cloud)).toMatchObject({ token: "owner-connection" });
  ownerToken(app);
  expect(await doubaoRunCredential(app, OWNER, cloud)).toMatchObject({ token: "owner-token" });
  expect(await doubaoTokenSource(app, OWNER, { env: { DOUBAO_APP_ID: "other" } })).toBeNull();
});

it("falls back to the owner's enabled connection for the same app when the separate login cannot renew", async () => {
  const app = await setup();
  await connect(app, OWNER, "connected");
  const stale = { appId: "demo", accessToken: "old", expiresAt: new Date(0).toISOString(), refreshToken: "stale", savedAt: "" };
  saveDoubaoToken(app.home, stale);
  setDoubaoFetchForTests(async () => new Response(JSON.stringify({ error: "invalid_grant" })));
  expect(await doubaoRunCredential(app, OWNER, cloud)).toMatchObject({ token: "connected", appId: "demo" });
  saveDoubaoToken(app.home, { ...stale, appId: "other" });
  expect(await doubaoRunCredential(app, OWNER, { env: { DOUBAO_APP_ID: "other" } })).toBeNull();
  await setFeatureOff(app, OWNER, "lark", "doubao", true);
  expect(await doubaoRunCredential(app, OWNER, cloud)).toBeNull();
});

it("availability and candidates follow the run's user even without an owner token", async () => {
  const app = await setup();
  await createUser(app, { id: "user-a", name: "用户 A" });
  app.config.agents.profiles = [cloud, local];
  app.config.agents.routing.candidates = [{ profile: cloud.id, when: "写作" }];
  expect(await backendAvailable(cloud, app.home, app, "user-a")).toBe(false);
  expect(await candidateProfiles(app, undefined, "user-a")).toEqual([]);
  await connect(app, "user-a");
  expect(await backendAvailable(cloud, app.home, app, "user-a")).toBe(true);
  expect((await candidateProfiles(app, undefined, "user-a")).map(p => p.id)).toEqual([cloud.id]);
  expect(await candidateProfiles(app, undefined, OWNER)).toEqual([]);
});

it("uses the member's grant for commands and short calls without a run id", async () => {
  const app = await setup();
  const userId = "user-a";
  await createUser(app, { id: userId, name: "用户 A" });
  app.config.agents.profiles = [cloud];
  app.config.agents.default = cloud.id;
  await connect(app, userId);
  const selected = async (account: string) => {
    const parsed = await parseAiCommand(app, "/cloud", account);
    return parsed && typeof parsed !== "string" ? parsed.spec.ai?.profile : undefined;
  };
  expect(await selected(userId)).toBe(cloud.id);
  expect(await selected(OWNER)).toBeUndefined();
  ownerToken(app);
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fake", stopReason: "end_turn" });
  expect(await askModel(app, "判断", { task: "judge", userId })).toBe("完成");
  expect(backend.mock.calls[0][1].id).toBe(cloud.id);
  expect(backend.mock.calls[0][2].userId).toBe(userId);
  await setFeatureOff(app, userId, "lark", "doubao", true);
  backend.mockClear();
  await askModel(app, "判断", { task: "judge", userId });
  expect(backend.mock.calls.some(([, p]) => p.id === cloud.id)).toBe(false);
  expect(await selected(userId)).toBeUndefined();
  expect(await selected(OWNER)).toBe(cloud.id);
});

it("validates cloud model choices against the caller's cache, without carrying a model across accounts", async () => {
  const app = await setup();
  const userId = "user-a";
  await createUser(app, { id: userId, name: "用户 A" });
  app.config.agents.profiles = [cloud];
  await connect(app, userId);
  ownerToken(app);
  const catalog = (model: string) => ({ at: new Date().toISOString(), agent: "demo", models: [model], efforts: [] });
  await saveProbe(app, cloud.id, catalog("model-a"), userId);
  await saveProbe(app, cloud.id, catalog("model-b"));
  const check = (id: string, model: string) => validateExecution(app,
    { profile: cloud.id, source: "user", model, reason: "指定" }, id, false, null);
  expect((await check(userId, "model-a"))?.model).toBe("model-a");
  expect((await check(OWNER, "model-b"))?.model).toBe("model-b");
  await expect(() => check(userId, "model-b")).rejects.toThrow("检测结果");
  await expect(() => check(OWNER, "model-a")).rejects.toThrow("检测结果");
});

it("checks both pair roles with the member's own cloud grant even when the installation has no token", async () => {
  const app = await setup();
  const userId = "user-a";
  await createUser(app, { id: userId, name: "用户 A" });
  await connect(app, userId);
  const worker = { ...local, model: "gpt-5" };
  const partner = { ...cloud, model: "claude-opus", allowClasses: ["pair" as const] };
  app.config.agents.profiles = [worker, partner];
  app.config.agents.groups = [{ id: "standard", name: "标准", items: [{ profile: worker.id }, { profile: partner.id }] }];
  app.config.webUrl = "http://127.0.0.1:4317";
  Object.assign(app.config.agents.cloudTools, { enabled: true, privateAddress: true, credentialIn: "message", backends: [partner.id], tools: ["pair_progress", "pair_look"] });
  const probe = await probeCloud(app, partner.id, async (_app, _profile, req) => ({
    text: fakeCloudReceipt(app, req.prompt.match(/challenge\/([\w-]+)/)![1], "header"), agent: "test", stopReason: "end_turn",
  }), OWNER);
  await confirmProbe(app, partner.id, probe.id, OWNER);
  app.config.pairing.double.ai = { profile: partner.id };
  app.config.agents.roles["pair-watcher"] = partner.id;
  const choose = async () => [await doubleAI(app, worker, { role: "assistant" }, userId),
    await watchAI(app, { profile: worker.id, model: worker.model }, userId)];
  for (const choice of await choose()) expect(choice).toMatchObject({ profile: { id: partner.id } });
  ownerToken(app);
  await setFeatureOff(app, userId, "lark", "doubao", true);
  for (const choice of await choose()) expect(choice).toMatchObject({ skip: "no-ai" });
});

it("cloud classes have known defaults, explicit empty means none, and local profiles remain unrestricted", async () => {
  const app = await setup(); ownerToken(app);
  expect(doubaoAllowedClasses(cloud)).toEqual(["chat", "writing", "lint", "routine"]);
  expect(await backendEligibilityReason(app, cloud, { userId: "owner", classId: policyScope(app, "replay-arm")?.purpose })).toBeTruthy();
  expect(await backendEligibilityReason(app, cloud, { userId: "owner", classId: "chat" })).toBeUndefined();
  expect(await backendEligibilityReason(app, cloud, { userId: "owner", classId: "watch" })).toContain("不接");
  expect(await backendEligibilityReason(app, cloud, { userId: "owner", classId: "writing" })).toBeUndefined();
  expect(await backendEligibilityReason(app, { ...cloud, allowClasses: [] }, { userId: "owner", classId: "chat" })).toContain("不接");
  expect(await backendEligibilityReason(app, local, { userId: "owner", classId: "coding" })).toBeUndefined();
  expect(await backendEligibilityReason(app, { ...local, allowClasses: ["chat"] }, { userId: "owner", classId: "coding" })).toContain("不接");
  expect(agentProfileSchema.safeParse({ ...cloud, allowClasses: ["unknown"] }).success).toBe(false);
  app.config.agents.profiles = [cloud];
  expect((await policyBackends(app, "owner")).find(p => p.id === cloud.id)).toMatchObject({ allowClasses: doubaoAllowedClasses(cloud), allowClassesDefault: true });
});

it("automatic choice sees no forbidden cloud candidate", async () => {
  const app = await setup(); ownerToken(app);
  app.config.agents.profiles = [cloud, local];
  app.config.agents.groups.push({ id: "group-a", name: "示例组", items: [{ profile: cloud.id }, { profile: local.id }] });
  app.config.agents.policy.classes.watch = { use: ["group-a"], deny: [], strict: true, order: "fixed", said: [] };
  const chosen = await chooseAI(app, { userId: "owner", scene: "tasks", task: "巡检", who: "heartbeat", current: cloud, scope: policyScope(app, "heartbeat") });
  expect(chosen?.order.map(p => p.id)).toEqual([local.id]);
});

it.each(["class", "cloud-false", "no-token"])("named cloud backend is skipped for %s, including pinned fallback never", async why => {
  const app = await setup();
  if (why !== "no-token") ownerToken(app);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [cloud, local]; app.config.agents.default = cloud.id;
  app.config.agents.fallback = [{ profile: local.id }];
  app.config.agents.routing.pinnedFallback = "never";
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fake", stopReason: "end_turn" });
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "测试" });
  const spec = agentSpecSchema.parse({ name: "test-spec", description: "测试", class: why === "class" ? "watch" : "writing", cloud: why === "cloud-false" ? false : undefined });
  const statuses: string[] = [];
  const result = await runRole(app, { role: "assistant", spec: { ...spec, prompt: "写作" }, requiredTools: [], spaceId: "personal", task: "任务", runId: r.id, execution: { profile: cloud.id, source: "user", reason: "点名" }, onEvent: e => { if (e.type === "status") statuses.push(e.text); } });
  expect(result.profileId).toBe(local.id);
  expect(backend.mock.calls.map(c => c[1].id)).toEqual([local.id]);
  expect(statuses.some(t => t.includes("跳过后端 cloud"))).toBe(true);
});

it("model probe uses the member grant", async () => {
  const app = await setup(); await createUser(app, { id: "user-a", name: "用户 A" }); await connect(app, "user-a");
  setDoubaoFetchForTests(async (url, init) => {
    expect(String(url)).toContain("/models");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer member-token");
    return ok({ models: [{ id: "ep-a", name: "模型 A", reasoning_efforts: ["low"] }] });
  });
  expect(await probeProfile(cloud, app, "user-a")).toMatchObject({ models: ["ep-a"], modelNames: { "ep-a": "模型 A" } });
});

it.each([false, true])("a member uses their cloud grant under strict local isolation (role group=%s)", async grouped => {
  const app = await setup(); await createUser(app, { id: "user-a", name: "用户 A" }); await connect(app, "user-a");
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [cloud, local]; app.config.agents.default = cloud.id;
  app.config.agents.accountIsolation = "require";
  if (grouped) {
    app.config.agents.default = local.id;
    app.config.agents.groups.push({ id: "member-cloud", name: "成员云端", items: [{ profile: cloud.id }] });
    app.config.agents.roleGroups.assistant = "member-cloud";
  }
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fake", stopReason: "end_turn" });
  const r = await createRun(app, { kind: "ask", title: "成员任务", userId: "user-a" });
  const result = await runRole(app, { role: "assistant", requiredTools: [], spaceId: "personal-user-a", task: "任务", runId: r.id });
  expect(result.profileId).toBe(cloud.id);
  expect(backend.mock.calls[0][2].userId).toBe("user-a");
});

it("dispatch and cleanup use the persisted run user, including recovery", async () => {
  const app = await setup(); await createUser(app, { id: "user-a", name: "用户 A" }); await connect(app, "user-a"); ownerToken(app);
  const r = await createRun(app, { kind: "ask", title: "成员任务", userId: "user-a" });
  let failDelete = true;
  setDoubaoFetchForTests(async (url, init) => {
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer member-token");
    if (init?.method === "DELETE") return failDelete ? new Response(null, { status: 503 }) : ok({});
    if (String(url).endsWith("/sessions")) return ok({ id: "S1", messages: [{ id: "Q1" }] });
    if (String(url).endsWith("/S1")) return ok({ session: { status: "idle" } });
    return new Response('event: message.completed\ndata: {}\n\n');
  });
  await dispatch.runBackend(app, cloud, { cwd: app.home, runId: r.id, userId: OWNER, prompt: "任务" }, () => {});
  expect(await one(app.db, "select user_id,app_id from session_cleanup where session_id='S1'")).toEqual({ user_id: "user-a", app_id: "demo" });
  await run(app.db, "update session_cleanup set owner_pid=0,ready=1,retry_at='' where session_id='S1'");
  failDelete = false;
  await recoverSessionCleanup(app, () => {});
  expect(await one(app.db, "select session_id from session_cleanup where session_id='S1'")).toBeUndefined();
});
