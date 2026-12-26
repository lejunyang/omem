import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId, updateUser } from "../../../../src/core/users.ts";
import { loadPlugins, setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { clearBearerCache } from "../../../../src/kernel/identity/login/authenticators.ts";
import { cloudWhoami } from "../../../../src/kernel/identity/login/cloud-identity.ts";
import { cloudAccess, cloudFailure, cloudLevel, confirmProbe, lastProbe, probeCloud, probeReceipt } from "../../../../src/kernel/agent/backends/cloud-probe.ts";
import { DOUBAO_SCOPES, saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { fakeCloudReceipt } from "../../../fake-cloud-probe.ts";
import { authenticateCloudIdentity } from "../../../../src/kernel/identity/login/cloud-identity.ts";
import { issueCloudCredential, cloudRequest, cloudTurn } from "../../../../src/kernel/agent/backends/cloud-tools.ts";
import { createRun, getRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { backendCapabilities, protectedFirst, runsProtectedCommands } from "../../../../src/kernel/agent/backends/capabilities.ts";
import { backendEligibilityReason, doubaoAllowedClasses } from "../../../../src/kernel/agent/backends/backend-eligibility.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { chooseAI } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { agentSpecSchema } from "../../../../src/kernel/agent/prompt/specs.ts";
import { runBackend } from "../../../../src/kernel/agent/run/dispatch.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  setDoubaoFetchForTests(null); clearBearerCache();
  for (const app of apps.splice(0)) { await setPluginEnabled(app, "sandboxkit", false); closeVault(app.home); app.db.close(); }
});
const profile = agentProfileSchema.parse({ id: "cloud-p2", transport: "doubao", command: "unused" });
export async function cloudP2App() {
  const app = await testApp(); apps.push(app);
  await updateUser(app, "owner", { email: "owner@example.com" });
  await createUser(app, { id: "other", name: "其他用户", email: "other@example.com" });
  app.config.webUrl = "https://8.8.8.8";
  app.config.agents.profiles = [profile];
  Object.assign(app.config.agents.cloudTools, { enabled: true, backends: [profile.id], credentialIn: "message" });
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
  await loadPlugins(app, [{ dir: resolve(import.meta.dirname, "../../../fixtures/cloud-plugins"), source: "builtin" }]);
  await setPluginEnabled(app, "sandboxkit", true);
  setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 0, data: { email: "owner@example.com" } })));
  return app;
}
const environment = { git: "git version 2.40.0", node: "v22.18.0", cli: "0.0.2", commands: { "sample-query": "/bin/sample-query" } };
export async function receiveP2(app: Awaited<ReturnType<typeof testApp>>, prompt: string, person = "owner", env = true) {
  const nonce = prompt.match(/challenge\/([\w-]+)/)![1];
  fakeCloudReceipt(app, nonce, "header");
  if (env) probeReceipt(app, nonce, "POST", undefined, environment);
  const id = prompt.match(/--probe ([\w-]+)/)![1];
  await cloudWhoami(app, `sample:${person}:${Date.now() + 3600_000}`, id);
  return { text: "模型自己的汇报不参与判定", agent: "test", stopReason: "end_turn" };
}

it("uses host receipts for all L2 checks and requires this person's confirmation", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => {
    const nonce = req.prompt.match(/challenge\/([\w-]+)/)![1];
    expect(() => probeReceipt(app, nonce, "POST", undefined, { ...environment, commands: { "undeclared-query": "/bin/undeclared-query" } })).toThrow("格式有误");
    return receiveP2(app, req.prompt);
  }, "owner");
  expect(result).toMatchObject({ level: 2, identity: { userId: "owner", authenticator: "sandboxkit-login" }, environment });
  expect(result.confirmation).toContain("能以你的身份操作飞书（建文档、发消息）");
  expect(await cloudLevel(app, profile, "owner")).toBe(0);
  await expect(() => confirmProbe(app, profile.id, result.id, "owner", "other")).rejects.toThrow("由本人统一确认");
  await confirmProbe(app, profile.id, result.id, "owner");
  expect(await cloudAccess(app, profile, undefined, "owner")).toMatchObject({ level: 2, mode: "header" });
  expect(await cloudLevel(app, profile, "other")).toBe(0);
  app.config.webUrl = "https://8.8.4.4";
  expect(await cloudLevel(app, profile, "owner")).toBe(0);
});

it("runs a temporary Doubao session through the fake OpenAPI rather than the model-list probe", async () => {
  const app = await cloudP2App();
  app.config.agents.doubao.project = "";
  let created = false;
  setDoubaoFetchForTests(async (url, init) => {
    const path = String(url);
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
    if (path.endsWith("/user_info")) return ok({ email: "owner@example.com" });
    if (path.endsWith("/v1/sessions") && init?.method === "POST") {
      created = true;
      const body = JSON.parse(String(init.body));
      const prompt = body.initial_events[0].contents[0].text as string;
      if (prompt.includes("/challenge/")) await receiveP2(app, prompt);
      return ok({ id: "S-probe", messages: [{ id: "Q-probe" }] });
    }
    if (path.includes("/events/Q-probe")) return new Response('event: message.completed\ndata: {}\n\n', { headers: { "content-type": "text/event-stream" } });
    if (init?.method === "DELETE") return ok({});
    throw new Error(`Unexpected fake request: ${path}`);
  });
  const result = await probeCloud(app, profile.id, undefined, "owner");
  expect(created).toBe(true);
  expect(result.level).toBe(2);
  const id = (await createRun(app, { userId: "owner", kind: "ask", title: "云端回答" })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  await runBackend(app, profile, { cwd: app.home, prompt: "按已有材料回答", runId: id, capabilities: await backendCapabilities(profile) }, () => {});
  expect((await getRun(app, id)).output.cloudExecution).toMatchObject({ backend: "doubao", commandsApproved: false });
});

it.each(["other", "missing environment"])("does not promote an incomplete or wrong identity (%s)", async issue => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt, issue === "other" ? "other" : "owner", issue !== "missing environment"), "owner");
  expect(result.level).toBe(1);
  expect(result.reason).toContain(issue === "other" ? "不一致" : "环境探测未完成");
});

it("gives a member the owner's confirmed level once they authorized Doubao, without probing themselves", async () => {
  const app = await cloudP2App();
  testLarkConfig(app).appId = "demo";
  // Not authorized yet: no level, whatever the owner confirmed.
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt), "owner");
  await confirmProbe(app, profile.id, result.id, "owner");
  expect((await cloudAccess(app, profile, undefined, "other")).reason).toBe("还没授权豆包云端 AI");
  await storeConnection(app, { userId: "other", provider: "lark", accountId: "other", accountName: "示例成员", scopes: DOUBAO_SCOPES, accessToken: "other-token", expiresIn: 7200 });
  expect(await cloudLevel(app, profile, "other")).toBe(2);
  expect(await cloudLevel(app, profile, "owner")).toBe(2);
  // A member cannot probe or confirm; their failing turns lower nothing for anyone.
  await expect(probeCloud(app, profile.id, async () => ({ text: "", agent: "test", stopReason: "end_turn" }), "other")).rejects.toThrow("由本人统一探测");
  await expect(() => confirmProbe(app, profile.id, result.id, "other")).rejects.toThrow("由本人统一确认");
  for (const id of ["m-a", "m-b", "m-c"]) await cloudFailure(app, profile, "other", id, "成员的身份绑定失败");
  expect(await cloudLevel(app, profile, "other")).toBe(2);
  const server = await startServer(app, { port: 0, quiet: true, host: "127.0.0.1", secure: false });
  try {
    const headers = { authorization: `Bearer sample:other:${Date.now() + 3600_000}` };
    const status = await server.inject({ url: "/api/me/cloud-tools", headers });
    expect(status.json().profiles.find((p: { backend: string }) => p.backend === profile.id)).toMatchObject({ userId: "other", level: 2, shared: true, active: { id: result.id } });
    const probe = await server.inject({ method: "POST", url: "/api/me/cloud-tools/probe", headers, payload: { backend: profile.id } });
    expect(probe.statusCode).toBe(403);
  } finally { await server.close(); }
});

it("tells the owner once which item changed when a confirmation stops applying", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt), "owner");
  await confirmProbe(app, profile.id, result.id, "owner");
  expect(await cloudLevel(app, profile, "owner")).toBe(2);
  await setPluginEnabled(app, "sandboxkit", false);
  const reason = (await cloudAccess(app, profile, undefined, "owner")).reason!;
  expect(reason).toContain("插件提供的身份来源变了：去掉 sandboxkit");
  expect(reason).toContain("启用的插件变了：去掉 sandboxkit");
  await cloudAccess(app, profile, undefined, "owner"); await cloudLevel(app, profile, "owner");
  const notes = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '%确认失效%'");
  expect(notes).toHaveLength(1);
  expect(notes[0].body).toContain("去掉 sandboxkit");
  await setPluginEnabled(app, "sandboxkit", true);
  expect(await cloudLevel(app, profile, "owner")).toBe(2);
  // An old record with only the hash: it says it cannot tell which item.
  await run(app.db, "update kv set value=? where key=?", JSON.stringify({ ...await lastProbe(app, profile.id, "owner", true), fingerprint: "old", fingerprintParts: undefined }), 'cloud-tools:active:["cloud-p2","owner"]');
  expect((await cloudAccess(app, profile, undefined, "owner")).reason).toContain("旧版本");
});

it("counts failing turns once and downgrades after three, with one notification", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt), "owner");
  await confirmProbe(app, profile.id, result.id, "owner");
  for (const id of ["turn-a", "turn-a", "turn-b", "turn-c", "turn-c"]) await cloudFailure(app, profile, "owner", id, "身份绑定失败");
  expect(await lastProbe(app, profile.id, "owner", true)).toMatchObject({ level: 1, failures: 0 });
  app.config.agents.cloudTools.credentialIn = "channel";
  expect(await cloudLevel(app, profile, "owner")).toBe(1);
  expect((await cloudAccess(app, profile, undefined, "owner")).reason).toContain("安全凭据通道");
  expect(await all(app.db, "select id from notifications where title='豆包云端能力已降级'")).toHaveLength(1);
});

async function confirmedP2() {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt), "owner");
  await confirmProbe(app, profile.id, result.id, "owner");
  const id = (await createRun(app, { kind: "ask", title: "示例云端运行", userId: "owner" })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  const ctx = { app, actor: "agent" as const, runId: id, userId: "owner", spaceId: "personal", spaces: ["personal"], tools: new Set(["list_spaces", "write_page"]) };
  return { app, id, ctx, token: `sample:owner:${Date.now() + 3600_000}` };
}

it.each(["ticket only", "different person"])("rejects a run ticket with no matching identity (%s)", async variant => {
  const { app, id, ctx } = await confirmedP2();
  const grant = await issueCloudCredential(app, profile, ctx);
  try {
    const identity = variant === "ticket only" ? undefined : await authenticateCloudIdentity(app, `sample:other:${Date.now() + 3600_000}`);
    await expect(cloudRequest(app, grant.secret, "header", "list_spaces", {}, identity)).rejects.toThrow("独立身份不匹配");
    await cloudFailure(app, profile, "owner", "another-running-turn", "另一个并发运行失败");
    await expect(cloudRequest(app, grant.secret, "header", "list_spaces", {}, identity)).rejects.toThrow("独立身份不匹配");
    expect(await lastProbe(app, profile.id, "owner", true)).toMatchObject({ level: 2, failures: 2 });
    expect((await runEvents(app, id)).some(e => e.type === "tool" && (e.data as { status: string }).status === "failed")).toBe(true);
  } finally { await grant.release(); }
});

it("routes identity alone to peer-agent and ticket plus identity to all role tools, including omem_call", async () => {
  const { app, id, ctx, token } = await confirmedP2();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true, secure: false });
  const grant = await issueCloudCredential(app, profile, ctx);
  try {
    const headers = { authorization: "Bearer " + token };
    const peer = await server.inject({ method: "POST", url: "/api/tools/list_spaces", headers, payload: {} });
    expect(peer.statusCode).toBe(200);
    expect(await all(app.db, "select id from runs where kind='peer-agent' and coalesce(user_id,'owner')='owner'")).toHaveLength(1);
    const bound = { ...headers, "x-omem-run-ticket": grant.secret };
    const cliEnv = { ...process.env, OMEM_URL: app.baseUrl, OMEM_TOKEN: "", OMEM_RUN_TICKET: grant.secret,
      SAMPLE_CREDENTIAL: token, OMEM_AUTH_CMD: `"${process.execPath}" -e "process.stdout.write(process.env.SAMPLE_CREDENTIAL)"` };
    const cli = resolve(import.meta.dirname, "../../../../packages/cli/src/main.ts");
    const identity = await promisify(execFile)(process.execPath, [cli, "whoami", "--url", app.baseUrl], { env: cliEnv });
    expect(JSON.parse(identity.stdout)).toMatchObject({ authenticator: "sandboxkit-login", userId: "owner" });
    const called = await promisify(execFile)(process.execPath, [cli, "tool", "list_spaces"], { env: cliEnv });
    expect(called.stdout).toContain("personal");
    const listed = await server.inject({ url: "/api/tools", headers: bound });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().tools.map((t: { name: string }) => t.name)).toContain("write_page");
    const direct = await server.inject({ method: "POST", url: "/api/tools/list_spaces", headers: bound, payload: {} });
    expect(direct.json().isError).toBe(false);
    const indirect = await server.inject({ method: "POST", url: "/api/tools/omem_call", headers: bound, payload: { tool: "list_spaces", args: {} } });
    expect(indirect.json().isError).toBe(false);
    const denied = await server.inject({ method: "POST", url: "/api/tools/omem_call", headers: bound, payload: { tool: "save_agent", args: {} } });
    expect(denied.json().isError).toBe(true);
    const events = JSON.stringify(await runEvents(app, id));
    expect(events).toContain('"via":"cloud-http"');
    expect(events).not.toContain(grant.secret);
  } finally { await grant.release(); await server.close(); }
});

it("emits the connection command, redacts the ticket and falls back to materials after a failed binding", async () => {
  const { app, id, ctx } = await confirmedP2();
  const emitted: unknown[] = [];
  let attempts = 0;
  let secret = "";
  const result = await cloudTurn(app, profile, ctx, { cwd: app.home, prompt: "材料", system: "说明\n\n## 云端工具\n工具说明", runId: id }, e => emitted.push(e), async (req, emit) => {
    attempts++;
    if (attempts === 2) { expect(req.mcp).toBeUndefined(); expect(req.prompt).not.toContain("oct_"); return { text: "已有材料的答案", agent: "fake", stopReason: "end_turn" }; }
    expect(req.prompt).toContain("OMEM_AUTH_CMD='printenv SAMPLE_CREDENTIAL'");
    secret = req.prompt.match(/oct_[\w-]+/)![0];
    emit({ type: "prompt", via: "message", systemSent: true, instructions: 0, message: 0, texts: { message: req.prompt } });
    await expect(cloudRequest(app, secret, "header", "list_spaces")).rejects.toThrow("独立身份");
    return { text: secret, agent: "fake", stopReason: "end_turn" };
  });
  expect(result.text).toBe("已有材料的答案"); expect(attempts).toBe(2);
  expect(JSON.stringify(emitted)).not.toContain(secret);
  expect((await lastProbe(app, profile.id, "owner", true))?.failures).toBe(1);
});

it("renews an expired probe credential from a successful live identity, and a stale sample alone lowers nothing", async () => {
  const { app, ctx, token } = await confirmedP2();
  const old = (await lastProbe(app, profile.id, "owner", true))!;
  const expire = () => run(app.db, "update kv set value=? where key=?", JSON.stringify({ ...old, identity: { ...old.identity, expiresAt: new Date(Date.now() - 1000).toISOString() } }), 'cloud-tools:active:["cloud-p2","owner"]');
  await expire();
  const grant = await issueCloudCredential(app, profile, ctx);
  const identity = await authenticateCloudIdentity(app, token);
  await expect(cloudRequest(app, grant.secret, "header", "list_spaces", {}, identity)).resolves.toMatchObject({ isError: false });
  expect(Date.parse((await lastProbe(app, profile.id, "owner", true))!.identity!.expiresAt!)).toBeGreaterThan(Date.now());
  await grant.release(); await expire();
  // The sample identity's two-hour token runs out between turns: that alone is no reason to probe again or drop a level.
  expect(await cloudLevel(app, profile, "owner")).toBe(2);
  await cloudFailure(app, profile, "owner", "expired-turn", "凭据已过期且没有新身份");
  expect(await cloudLevel(app, profile, "owner")).toBe(2);
  expect(await lastProbe(app, profile.id, "owner", true)).toMatchObject({ level: 2, failures: 1 });
});

it("confirms a probe whose identity sample has since expired", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt), "owner");
  await run(app.db, "update kv set value=? where key=?", JSON.stringify({ ...result, identity: { ...result.identity, expiresAt: new Date(Date.now() - 1000).toISOString() } }), 'cloud-tools:probe:["cloud-p2","owner"]');
  await confirmProbe(app, profile.id, result.id, "owner");
  expect(await cloudLevel(app, profile, "owner")).toBe(2);
});

it("derives role tools, default classes and read-only command candidates from this person's L2", async () => {
  const { app, id } = await confirmedP2();
  app.baseUrl = "http://127.0.0.1:4317";
  expect(await backendCapabilities(profile, app, "owner")).toMatchObject({ omemAccess: "cloud-cli", localTools: false });
  const spec = { ...agentSpecSchema.parse({ name: "sample-cloud", description: "示例云端档案", space: "personal", tools: ["list_spaces", "write_page"] }), prompt: "按材料写说明" };
  const prep = await prepareRun(app, { actor: { spec }, profileId: profile.id, runId: id, spaceId: "personal" });
  expect(prep.tools.has("write_page")).toBe(true);
  expect(prep.capabilities.omemAccess).toBe("cloud-cli");
  expect(doubaoAllowedClasses(profile, 2)).toEqual(["chat", "writing", "lint", "routine", "watch", "agents"]);
  expect(doubaoAllowedClasses({ allowClasses: [] }, 2)).toEqual([]);
  expect(await backendEligibilityReason(app, profile, { classId: "watch", userId: "owner" })).toBeUndefined();
  expect(await backendEligibilityReason(app, profile, { classId: "watch", userId: "other" })).toContain("没有授权");
  expect(await backendEligibilityReason(app, { ...profile, allowClasses: ["coding"] }, { userId: "owner", classId: "coding" })).toContain("L3");
  const fallback = agentProfileSchema.parse({ id: "shell", transport: "acp", command: process.execPath });
  const enabled = { ...profile, cloudCommands: true };
  expect((await protectedFirst([profile, fallback], app, "owner", true))[0].id).toBe(fallback.id);
  expect((await protectedFirst([enabled, fallback], app, "owner", true))[0].id).toBe(profile.id);
  expect(await runsProtectedCommands(profile, app, "owner", true)).toBe(false);
  expect(await runsProtectedCommands(enabled, app, "owner", true)).toBe(true);
  expect(await runsProtectedCommands(enabled, app, "owner", false)).toBe(false);
  expect(await backendEligibilityReason(app, enabled, { userId: "owner", classId: "watch", protectedCommandWrite: true })).toContain("只派给本机");
  app.config.agents.profiles = [enabled, fallback];
  app.config.agents.groups = [{ id: "cloud-test", name: "示例巡检", spread: false, items: [{ profile: profile.id }, { profile: fallback.id }] }];
  app.config.agents.policy.classes.watch = { use: ["cloud-test"], deny: [], order: "fixed", strict: false, said: [] };
  const selected = await chooseAI(app, { userId: "owner", scope: policyScope(app, "heartbeat"), scene: "tasks", task: "只读巡检", who: "heartbeat", current: enabled, protectedCommands: true });
  expect(selected?.order[0].id).toBe(profile.id);
  const write = await chooseAI(app, { userId: "owner", scope: policyScope(app, "heartbeat"), scene: "tasks", task: "执行需要审批的写操作", who: "heartbeat", current: enabled, protectedCommands: true, protectedCommandWrite: true });
  expect(write?.order.some(p => p.transport === "doubao")).toBe(false);
});

it("gives the owner's L2 cloud runs run_protected_command for reads, and tells them so; not a member's, not without declared commands", async () => {
  const { app, id } = await confirmedP2();
  app.baseUrl = "http://127.0.0.1:4317";
  testLarkConfig(app).appId = "demo";
  await storeConnection(app, { userId: "other", provider: "lark", accountId: "other", accountName: "示例成员", scopes: DOUBAO_SCOPES, accessToken: "other-token", expiresIn: 7200 });
  const memberRun = (await createRun(app, { kind: "ask", title: "示例成员的云端运行", userId: "other" })).id;
  const prep = (userId?: string) => prepareRun(app, { actor: { role: "assistant" }, profileId: profile.id, runId: userId ? memberRun : id, spaceId: userId ? personalSpaceId(userId) : "personal", ...(userId ? { userId } : {}) });
  expect((await prep()).tools.has("run_protected_command")).toBe(false);
  app.config.security.protectedCommands = [{ name: "sample-cli", state: [], loginEnv: [] }];
  const owner = await prep();
  expect(owner.capabilities.omemAccess).toBe("cloud-cli");
  expect(owner.tools.has("run_protected_command")).toBe(true);
  expect(owner.system).toContain("内部命令行（sample-cli）：用 omem 工具 run_protected_command 在 omem 所在的机器上运行");
  expect(owner.system).toContain("只能跑插件登记为只读的调用");
  const member = await prep("other");
  expect(member.capabilities.omemAccess).toBe("cloud-cli");
  expect(member.tools.has("run_protected_command")).toBe(false);
});
