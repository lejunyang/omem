import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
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
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../../src/core/db.ts";
import { recoverSessionCleanup } from "../../../../src/kernel/agent/session/session-cleanup.ts";
import { probeProfile } from "../../../../src/loops/improve/probe.ts";

const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
const local = agentProfileSchema.parse({ id: "local", transport: "acp", command: process.execPath });
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
const apps: ReturnType<typeof testApp>[] = [];
const setup = () => { const app = testApp(); apps.push(app); app.config.lark.appId = "demo"; app.config.agents.doubao.project = ""; return app; };
const connect = (app: ReturnType<typeof testApp>, userId: string, token = "member-token") => storeConnection(app, { userId, provider: "lark", accountId: userId, accountName: "用户 A", scopes: DOUBAO_SCOPES, accessToken: token, expiresIn: 7200 });
const ownerToken = (app: ReturnType<typeof testApp>) => saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
afterEach(() => { vi.restoreAllMocks(); setDoubaoFetchForTests(null); for (const app of apps.splice(0)) { closeVault(app.home); app.db.close(); } });

it("members use only their own enabled grant, and guests have none", async () => {
  const app = setup();
  createUser(app, { id: "user-a", name: "用户 A" });
  createUser(app, { id: "user-b", name: "用户 B" });
  ownerToken(app);
  expect(await doubaoRunCredential(app, "user-a", cloud)).toBeNull();
  connect(app, "user-a");
  expect(await doubaoRunCredential(app, "user-a", cloud)).toMatchObject({ token: "member-token", userId: "user-a" });
  expect(await doubaoRunCredential(app, "user-b", cloud)).toBeNull();
  expect(await doubaoRunCredential(app, "guest:one", cloud)).toBeNull();
  setFeatureOff(app, "user-a", "lark", "doubao", true);
  expect(await doubaoRunCredential(app, "user-a", cloud)).toBeNull();
});

it("owner prefers the separate Doubao login over their Feishu connection", async () => {
  const app = setup();
  connect(app, OWNER, "owner-connection");
  expect(await doubaoRunCredential(app, OWNER, cloud)).toMatchObject({ token: "owner-connection" });
  ownerToken(app);
  expect(await doubaoRunCredential(app, OWNER, cloud)).toMatchObject({ token: "owner-token" });
  expect(doubaoTokenSource(app, OWNER, { env: { DOUBAO_APP_ID: "other" } })).toBeNull();
});

it("availability and candidates follow the run's user even without an owner token", () => {
  const app = setup();
  createUser(app, { id: "user-a", name: "用户 A" });
  app.config.agents.profiles = [cloud, local];
  app.config.agents.routing.candidates = [{ profile: cloud.id, when: "写作" }];
  expect(backendAvailable(cloud, app.home, app, "user-a")).toBe(false);
  expect(candidateProfiles(app, undefined, "user-a")).toEqual([]);
  connect(app, "user-a");
  expect(backendAvailable(cloud, app.home, app, "user-a")).toBe(true);
  expect(candidateProfiles(app, undefined, "user-a").map(p => p.id)).toEqual([cloud.id]);
  expect(candidateProfiles(app, undefined, OWNER)).toEqual([]);
});

it("cloud classes have known defaults, explicit empty means none, and local profiles remain unrestricted", () => {
  const app = setup(); ownerToken(app);
  expect(doubaoAllowedClasses(cloud)).toEqual(["chat", "writing", "lint", "routine"]);
  expect(backendEligibilityReason(app, cloud, { userId: "owner", classId: policyScope(app, "replay-arm")?.classId })).toBeTruthy();
  expect(backendEligibilityReason(app, cloud, { userId: "owner", classId: "chat" })).toBeUndefined();
  expect(backendEligibilityReason(app, cloud, { classId: "watch" })).toContain("不接");
  expect(backendEligibilityReason(app, cloud, { classId: "writing" })).toBeUndefined();
  expect(backendEligibilityReason(app, { ...cloud, allowClasses: [] }, { classId: "chat" })).toContain("不接");
  expect(backendEligibilityReason(app, local, { classId: "coding" })).toBeUndefined();
  expect(backendEligibilityReason(app, { ...local, allowClasses: ["chat"] }, { classId: "coding" })).toContain("不接");
  expect(agentProfileSchema.safeParse({ ...cloud, allowClasses: ["unknown"] }).success).toBe(false);
  app.config.agents.profiles = [cloud];
  expect(policyBackends(app).find(p => p.id === cloud.id)).toMatchObject({ allowClasses: doubaoAllowedClasses(cloud), allowClassesDefault: true });
});

it("automatic choice sees no forbidden cloud candidate", async () => {
  const app = setup(); ownerToken(app);
  app.config.agents.profiles = [cloud, local];
  app.config.agents.groups.push({ id: "group-a", name: "示例组", items: [{ profile: cloud.id }, { profile: local.id }] });
  app.config.agents.policy.classes.watch = { use: ["group-a"], deny: [], strict: true, order: "fixed", said: [] };
  const chosen = await chooseAI(app, { scene: "tasks", task: "巡检", who: "heartbeat", current: cloud, scope: policyScope(app, "heartbeat") });
  expect(chosen?.order.map(p => p.id)).toEqual([local.id]);
});

it.each(["class", "cloud-false", "no-token"])("named cloud backend is skipped for %s, including pinned fallback never", async why => {
  const app = setup();
  if (why !== "no-token") ownerToken(app);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [cloud, local]; app.config.agents.default = cloud.id;
  app.config.agents.fallback = [{ profile: local.id }];
  app.config.agents.routing.pinnedFallback = "never";
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fake", stopReason: "end_turn" });
  const r = createRun(app, { userId: "owner", kind: "ask", title: "测试" });
  const spec = agentSpecSchema.parse({ name: "test-spec", description: "测试", class: why === "class" ? "watch" : "writing", cloud: why === "cloud-false" ? false : undefined });
  const statuses: string[] = [];
  const result = await runRole(app, { role: "assistant", spec: { ...spec, prompt: "写作" }, requiredTools: [], spaceId: "personal", task: "任务", runId: r.id, execution: { profile: cloud.id, source: "user", reason: "点名" }, onEvent: e => { if (e.type === "status") statuses.push(e.text); } });
  expect(result.profileId).toBe(local.id);
  expect(backend.mock.calls.map(c => c[1].id)).toEqual([local.id]);
  expect(statuses.some(t => t.includes("跳过后端 cloud"))).toBe(true);
});

it("model probe uses the member grant", async () => {
  const app = setup(); createUser(app, { id: "user-a", name: "用户 A" }); connect(app, "user-a");
  setDoubaoFetchForTests(async (url, init) => {
    expect(String(url)).toContain("/models");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer member-token");
    return ok({ models: [{ id: "ep-a", name: "模型 A", reasoning_efforts: ["low"] }] });
  });
  expect(await probeProfile(cloud, app, "user-a")).toMatchObject({ models: ["ep-a"], modelNames: { "ep-a": "模型 A" } });
});

it.each([false, true])("a member uses their cloud grant under strict local isolation (role group=%s)", async grouped => {
  const app = setup(); createUser(app, { id: "user-a", name: "用户 A" }); connect(app, "user-a");
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [cloud, local]; app.config.agents.default = cloud.id;
  app.config.agents.accountIsolation = "require";
  if (grouped) {
    app.config.agents.default = local.id;
    app.config.agents.groups.push({ id: "member-cloud", name: "成员云端", items: [{ profile: cloud.id }] });
    app.config.agents.roleGroups.assistant = "member-cloud";
  }
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fake", stopReason: "end_turn" });
  const r = createRun(app, { kind: "ask", title: "成员任务", userId: "user-a" });
  const result = await runRole(app, { role: "assistant", requiredTools: [], spaceId: "personal-user-a", task: "任务", runId: r.id });
  expect(result.profileId).toBe(cloud.id);
  expect(backend.mock.calls[0][2].userId).toBe("user-a");
});

it("dispatch and cleanup use the persisted run user, including recovery", async () => {
  const app = setup(); createUser(app, { id: "user-a", name: "用户 A" }); connect(app, "user-a"); ownerToken(app);
  const r = createRun(app, { kind: "ask", title: "成员任务", userId: "user-a" });
  let failDelete = true;
  setDoubaoFetchForTests(async (url, init) => {
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer member-token");
    if (init?.method === "DELETE") return failDelete ? new Response(null, { status: 503 }) : ok({});
    if (String(url).endsWith("/sessions")) return ok({ id: "S1", messages: [{ id: "Q1" }] });
    if (String(url).endsWith("/S1")) return ok({ session: { status: "idle" } });
    return new Response('event: message.completed\ndata: {}\n\n');
  });
  await dispatch.runBackend(app, cloud, { cwd: app.home, runId: r.id, userId: OWNER, prompt: "任务" }, () => {});
  expect(one(app.db, "select user_id,app_id from session_cleanup where session_id='S1'")).toEqual({ user_id: "user-a", app_id: "demo" });
  run(app.db, "update session_cleanup set owner_pid=0,ready=1,retry_at='' where session_id='S1'");
  failDelete = false;
  await recoverSessionCleanup(app, () => {});
  expect(one(app.db, "select session_id from session_cleanup where session_id='S1'")).toBeUndefined();
});
