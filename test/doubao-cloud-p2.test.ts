import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { all, run } from "../src/core/db.ts";
import { createUser, updateUser } from "../src/core/users.ts";
import { loadPlugins, setPluginEnabled } from "../src/plugins/registry.ts";
import { clearBearerCache } from "../src/auth/authenticators.ts";
import { cloudWhoami } from "../src/auth/cloud-identity.ts";
import { cloudAccess, cloudFailure, cloudLevel, confirmProbe, lastProbe, probeCloud, probeReceipt, reprobeCloudDue } from "../src/agents/cloud-probe.ts";
import { DOUBAO_SCOPES, saveDoubaoToken, setDoubaoFetchForTests } from "../src/agents/doubao.ts";
import { closeVault, storeConnection } from "../src/auth/vault.ts";
import { fakeCloudReceipt } from "./fake-cloud-probe.ts";
import { authenticateCloudIdentity } from "../src/auth/cloud-identity.ts";
import { issueCloudCredential, cloudRequest, cloudTurn } from "../src/agents/cloud-tools.ts";
import { createRun, getRun, runEvents } from "../src/agents/runs.ts";
import { backendCapabilities, protectedFirst, runsProtectedCommands } from "../src/agents/capabilities.ts";
import { backendEligibilityReason, doubaoAllowedClasses } from "../src/agents/backend-eligibility.ts";
import { prepareRun } from "../src/agents/runner.ts";
import { startServer } from "../src/server/http.ts";
import { chooseAI } from "../src/agents/choose-ai.ts";
import { policyScope } from "../src/agents/ai-policy.ts";
import { agentSpecSchema } from "../src/agents/specs.ts";
import { runBackend } from "../src/agents/dispatch.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(async () => {
  setDoubaoFetchForTests(null); clearBearerCache();
  for (const app of apps.splice(0)) { await setPluginEnabled(app, "sandboxkit", false); closeVault(app.home); app.db.close(); }
});
const profile = agentProfileSchema.parse({ id: "cloud-p2", transport: "doubao", command: "unused" });
export async function cloudP2App() {
  const app = testApp(); apps.push(app);
  updateUser(app, "owner", { email: "owner@example.com" });
  createUser(app, { id: "other", name: "其他用户", email: "other@example.com" });
  app.config.webUrl = "https://8.8.8.8";
  app.config.agents.profiles = [profile];
  Object.assign(app.config.agents.cloudTools, { enabled: true, backends: [profile.id], credentialIn: "message" });
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
  await loadPlugins(app, [{ dir: resolve(import.meta.dirname, "fixtures/cloud-plugins"), source: "builtin" }]);
  await setPluginEnabled(app, "sandboxkit", true);
  setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 0, data: { email: "owner@example.com" } })));
  return app;
}
const environment = { git: "git version 2.40.0", node: "v22.18.0", cli: "0.0.2", commands: { "sample-query": "/bin/sample-query" } };
export async function receiveP2(app: ReturnType<typeof testApp>, prompt: string, person = "owner", env = true) {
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
  });
  expect(result).toMatchObject({ level: 2, identity: { userId: "owner", authenticator: "sandboxkit-login" }, environment });
  expect(result.confirmation).toContain("能以你的身份操作飞书（建文档、发消息）");
  expect(cloudLevel(app, profile)).toBe(0);
  expect(() => confirmProbe(app, profile.id, result.id, "owner", "other")).toThrow("自己的身份");
  confirmProbe(app, profile.id, result.id);
  expect(cloudAccess(app, profile)).toMatchObject({ level: 2, mode: "header" });
  expect(cloudLevel(app, profile, "other")).toBe(0);
  app.config.webUrl = "https://8.8.4.4";
  expect(cloudLevel(app, profile)).toBe(0);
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
  const result = await probeCloud(app, profile.id);
  expect(created).toBe(true);
  expect(result.level).toBe(2);
  const id = createRun(app, { kind: "ask", title: "云端回答" }).id;
  run(app.db, "update runs set status='running' where id=?", id);
  await runBackend(app, profile, { cwd: app.home, prompt: "按已有材料回答", runId: id, capabilities: backendCapabilities(profile) }, () => {});
  expect(getRun(app, id).output.cloudExecution).toMatchObject({ backend: "doubao", commandsApproved: false });
});

it.each(["other", "missing environment"])("does not promote an incomplete or wrong identity (%s)", async issue => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt, issue === "other" ? "other" : "owner", issue !== "missing environment"));
  expect(result.level).toBe(1);
  expect(result.reason).toContain(issue === "other" ? "不一致" : "环境探测未完成");
});

it("lets a member probe and confirm their own token without sharing the owner's result", async () => {
  const app = await cloudP2App();
  app.config.lark.appId = "demo";
  storeConnection(app, { userId: "other", provider: "lark", accountId: "other", accountName: "示例成员", scopes: DOUBAO_SCOPES, accessToken: "other-token", expiresIn: 7200 });
  setDoubaoFetchForTests(async (_url, init) => {
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer other-token");
    return new Response(JSON.stringify({ code: 0, data: { email: "other@example.com" } }));
  });
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt, "other"), "other");
  expect(result.level).toBe(2);
  confirmProbe(app, profile.id, result.id, "other");
  expect(cloudLevel(app, profile, "other")).toBe(2);
  expect(cloudLevel(app, profile, "owner")).toBe(0);
  const server = await startServer(app, { port: 0, quiet: true, host: "127.0.0.1", secure: false });
  try {
    const headers = { authorization: `Bearer sample:other:${Date.now() + 3600_000}` };
    const status = await server.inject({ url: "/api/me/cloud-tools", headers });
    expect(status.json().profiles.find((p: { backend: string }) => p.backend === profile.id)).toMatchObject({ userId: "other", level: 2 });
    const confirm = await server.inject({ method: "POST", url: "/api/me/cloud-tools/probe/confirm", headers, payload: { backend: profile.id, id: result.id } });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json().confirmation).toContain("这一点 omem 拦不住");
  } finally { await server.close(); }
});

it("counts failing turns once and downgrades after three, with one notification", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  confirmProbe(app, profile.id, result.id);
  for (const id of ["turn-a", "turn-a", "turn-b", "turn-c", "turn-c"]) cloudFailure(app, profile, "owner", id, "身份绑定失败");
  expect(lastProbe(app, profile.id, "owner", true)).toMatchObject({ level: 1, failures: 0 });
  app.config.agents.cloudTools.credentialIn = "channel";
  expect(cloudLevel(app, profile)).toBe(1);
  expect(cloudAccess(app, profile).reason).toContain("安全凭据通道");
  expect(all(app.db, "select id from notifications where title='豆包云端能力已降级'")).toHaveLength(1);
});

it("weekly reprobe keeps unchanged confirmation and only notifies when the result changes", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  confirmProbe(app, profile.id, result.id);
  const age = new Date(Date.now() - 8 * 86400_000).toISOString();
  const old = { ...result, confirmed: true, at: age };
  run(app.db, "update kv set value=? where key=?", JSON.stringify(old), 'cloud-tools:active:["cloud-p2","owner"]');
  await reprobeCloudDue(app, Date.now(), async (_a, _p, req) => receiveP2(app, req.prompt));
  expect(cloudLevel(app, profile)).toBe(2);
  expect(lastProbe(app, profile.id, "owner", true)?.id).toBe(old.id);
  expect(all(app.db, "select id from notifications where title='豆包云端重探结果变化'")).toHaveLength(0);
  run(app.db, "update kv set value=? where key=?", JSON.stringify(old), 'cloud-tools:active:["cloud-p2","owner"]');
  await reprobeCloudDue(app, Date.now(), async (_a, _p, req) => receiveP2(app, req.prompt, "other"));
  expect(cloudLevel(app, profile)).toBe(2);
  const pending = lastProbe(app, profile.id)!;
  expect(pending).toMatchObject({ level: 1, confirmed: false });
  const notifications = all<{ body: string }>(app.db, "select body from notifications where title='豆包云端重探结果变化'");
  expect(notifications).toHaveLength(1);
  expect(notifications[0].body).toContain("结果待确认，当前仍使用已确认的 L2");
  confirmProbe(app, profile.id, pending.id);
  expect(cloudLevel(app, profile)).toBe(1);
});

it.each(["session error", "incomplete receipts"])("keeps confirmed L2 after an expired credential reprobe fails (%s)", async failure => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  confirmProbe(app, profile.id, result.id);
  const previous = { ...result, confirmed: true, at: new Date(Date.now() - 8 * 86400_000).toISOString(),
    identity: { ...result.identity!, expiresAt: new Date(Date.now() - 1000).toISOString() } };
  run(app.db, "update kv set value=? where key=?", JSON.stringify(previous), 'cloud-tools:active:["cloud-p2","owner"]');
  let attempts = 0;
  const execute = async (_a: unknown, _p: unknown, req: { prompt: string }) => {
    attempts++;
    if (failure === "session error") throw new Error("temporary session timeout");
    return receiveP2(app, req.prompt, "owner", false);
  };
  const now = Date.now();
  await reprobeCloudDue(app, now, execute);
  expect(lastProbe(app, profile.id, "owner", true)).toEqual(previous);
  expect(cloudLevel(app, profile)).toBe(2);
  expect(lastProbe(app, profile.id)).toMatchObject({ confirmed: false });
  expect(all<{ body: string }>(app.db, "select body from notifications where title='豆包云端重探未完成'")[0].body).toContain("这次重探没跑成");
  await reprobeCloudDue(app, now + 3600_000, execute);
  expect(attempts).toBe(2);
  expect(lastProbe(app, profile.id, "owner", true)).toEqual(previous);
});

async function confirmedP2() {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  confirmProbe(app, profile.id, result.id);
  const id = createRun(app, { kind: "ask", title: "示例云端运行", userId: "owner" }).id;
  run(app.db, "update runs set status='running' where id=?", id);
  const ctx = { app, actor: "agent" as const, runId: id, userId: "owner", spaceId: "personal", spaces: ["personal"], tools: new Set(["list_spaces", "write_page"]) };
  return { app, id, ctx, token: `sample:owner:${Date.now() + 3600_000}` };
}

it("keeps an issued L2 turn connected through an unchanged weekly reprobe", async () => {
  const { app, id, ctx, token } = await confirmedP2();
  const previous = { ...lastProbe(app, profile.id, "owner", true)!, at: new Date(Date.now() - 8 * 86400_000).toISOString() };
  run(app.db, "update kv set value=? where key=?", JSON.stringify(previous), 'cloud-tools:active:["cloud-p2","owner"]');
  const identity = await authenticateCloudIdentity(app, token);
  let turns = 0;
  await cloudTurn(app, profile, ctx, { cwd: app.home, runId: id, prompt: "读资料" }, () => {}, async turn => {
    turns++;
    const ticket = turn.prompt.match(/OMEM_RUN_TICKET='(oct_[\w-]+)'/)![1];
    expect(await cloudRequest(app, ticket, "header", "list_spaces", {}, identity)).toMatchObject({ isError: false });
    await reprobeCloudDue(app, Date.now(), async (_a, _p, req) => receiveP2(app, req.prompt));
    expect(cloudAccess(app, profile).probeId).toBe(previous.id);
    expect(await cloudRequest(app, ticket, "header", "list_spaces", {}, identity)).toMatchObject({ isError: false });
    return { text: "已读资料", agent: "fake", stopReason: "end_turn" };
  });
  expect(turns).toBe(1);
  expect(lastProbe(app, profile.id, "owner", true)).toMatchObject({ id: previous.id, level: 2, failures: 0 });
  expect(all(app.db, "select id from notifications where title='豆包云端重探结果变化'")).toHaveLength(0);
});

/** Promise.withResolvers is past the ES2023 lib the repo compiles against. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

it.each([1, 3])("does not replace live failure state recorded during reprobe (%s failing turns)", async failures => {
  const { app } = await confirmedP2();
  const previous = { ...lastProbe(app, profile.id, "owner", true)!, at: new Date(Date.now() - 8 * 86400_000).toISOString() };
  run(app.db, "update kv set value=? where key=?", JSON.stringify(previous), 'cloud-tools:active:["cloud-p2","owner"]');
  const started = deferred(), resume = deferred();
  const reprobe = reprobeCloudDue(app, Date.now(), async (_a, _p, req) => {
    started.resolve();
    await resume.promise;
    return receiveP2(app, req.prompt);
  });
  await started.promise;
  for (let i = 0; i < failures; i++) cloudFailure(app, profile, "owner", `live-turn-${i}`, "身份绑定失败");
  const current = lastProbe(app, profile.id, "owner", true);
  resume.resolve();
  await reprobe;
  expect(lastProbe(app, profile.id, "owner", true)).toEqual(current);
  expect(cloudLevel(app, profile)).toBe(failures === 3 ? 1 : 2);
  expect(lastProbe(app, profile.id)).toMatchObject({ level: 2, confirmed: false });
  expect(all(app.db, "select id from notifications where title='豆包云端重探结果变化'")).toHaveLength(0);
});

it.each(["ticket only", "different person"])("rejects a run ticket with no matching identity (%s)", async variant => {
  const { app, id, ctx } = await confirmedP2();
  const grant = issueCloudCredential(app, profile, ctx);
  try {
    const identity = variant === "ticket only" ? undefined : await authenticateCloudIdentity(app, `sample:other:${Date.now() + 3600_000}`);
    await expect(cloudRequest(app, grant.secret, "header", "list_spaces", {}, identity)).rejects.toThrow("独立身份不匹配");
    cloudFailure(app, profile, "owner", "another-running-turn", "另一个并发运行失败");
    await expect(cloudRequest(app, grant.secret, "header", "list_spaces", {}, identity)).rejects.toThrow("独立身份不匹配");
    expect(lastProbe(app, profile.id, "owner", true)).toMatchObject({ level: 2, failures: 2 });
    expect(runEvents(app, id).some(e => e.type === "tool" && (e.data as { status: string }).status === "failed")).toBe(true);
  } finally { grant.release(); }
});

it("routes identity alone to peer-agent and ticket plus identity to all role tools, including omem_call", async () => {
  const { app, id, ctx, token } = await confirmedP2();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true, secure: false });
  const grant = issueCloudCredential(app, profile, ctx);
  try {
    const headers = { authorization: "Bearer " + token };
    const peer = await server.inject({ method: "POST", url: "/api/tools/list_spaces", headers, payload: {} });
    expect(peer.statusCode).toBe(200);
    expect(all(app.db, "select id from runs where kind='peer-agent' and coalesce(user_id,'owner')='owner'")).toHaveLength(1);
    const bound = { ...headers, "x-omem-run-ticket": grant.secret };
    const cliEnv = { ...process.env, OMEM_URL: app.baseUrl, OMEM_TOKEN: "", OMEM_RUN_TICKET: grant.secret,
      SAMPLE_CREDENTIAL: token, OMEM_AUTH_CMD: `"${process.execPath}" -e "process.stdout.write(process.env.SAMPLE_CREDENTIAL)"` };
    const cli = resolve(import.meta.dirname, "../packages/cli/src/main.ts");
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
    const events = JSON.stringify(runEvents(app, id));
    expect(events).toContain('"via":"cloud-http"');
    expect(events).not.toContain(grant.secret);
  } finally { grant.release(); await server.close(); }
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
  expect(lastProbe(app, profile.id, "owner", true)?.failures).toBe(1);
});

it("renews an expired probe credential from a successful live identity and downgrades when none arrives", async () => {
  const { app, ctx, token } = await confirmedP2();
  const old = lastProbe(app, profile.id, "owner", true)!;
  const expire = () => run(app.db, "update kv set value=? where key=?", JSON.stringify({ ...old, identity: { ...old.identity, expiresAt: new Date(Date.now() - 1000).toISOString() } }), 'cloud-tools:active:["cloud-p2","owner"]');
  expire();
  const grant = issueCloudCredential(app, profile, ctx);
  const identity = await authenticateCloudIdentity(app, token);
  await expect(cloudRequest(app, grant.secret, "header", "list_spaces", {}, identity)).resolves.toMatchObject({ isError: false });
  expect(Date.parse(lastProbe(app, profile.id, "owner", true)!.identity!.expiresAt!)).toBeGreaterThan(Date.now());
  grant.release(); expire();
  cloudFailure(app, profile, "owner", "expired-turn", "凭据已过期且没有新身份");
  expect(cloudLevel(app, profile)).toBe(1);
});

it("derives role tools, default classes and read-only command candidates from this person's L2", async () => {
  const { app, id } = await confirmedP2();
  app.baseUrl = "http://127.0.0.1:4317";
  expect(backendCapabilities(profile, app)).toMatchObject({ omemAccess: "cloud-cli", localTools: false });
  const spec = { ...agentSpecSchema.parse({ name: "sample-cloud", description: "示例云端档案", space: "personal", tools: ["list_spaces", "write_page"] }), prompt: "按原件写说明" };
  const prep = prepareRun(app, { actor: { spec }, profileId: profile.id, runId: id, spaceId: "personal" });
  expect(prep.tools.has("write_page")).toBe(true);
  expect(prep.capabilities.omemAccess).toBe("cloud-cli");
  expect(doubaoAllowedClasses(profile, 2)).toEqual(["chat", "writing", "lint", "routine", "watch", "agents"]);
  expect(doubaoAllowedClasses({ allowClasses: [] }, 2)).toEqual([]);
  expect(backendEligibilityReason(app, profile, { classId: "watch", userId: "owner" })).toBeUndefined();
  expect(backendEligibilityReason(app, profile, { classId: "watch", userId: "other" })).toContain("没有授权");
  expect(backendEligibilityReason(app, { ...profile, allowClasses: ["coding"] }, { classId: "coding" })).toContain("L3");
  const fallback = agentProfileSchema.parse({ id: "shell", transport: "acp", command: process.execPath });
  const enabled = { ...profile, cloudCommands: true };
  expect(protectedFirst([profile, fallback], app, "owner", true)[0].id).toBe(fallback.id);
  expect(protectedFirst([enabled, fallback], app, "owner", true)[0].id).toBe(profile.id);
  expect(runsProtectedCommands(profile, app, "owner", true)).toBe(false);
  expect(runsProtectedCommands(enabled, app, "owner", true)).toBe(true);
  expect(runsProtectedCommands(enabled, app, "owner", false)).toBe(false);
  expect(backendEligibilityReason(app, enabled, { classId: "watch", protectedCommandWrite: true })).toContain("只派给本机");
  app.config.agents.profiles = [enabled, fallback];
  app.config.agents.groups = [{ id: "cloud-test", name: "示例巡检", spread: false, items: [{ profile: profile.id }, { profile: fallback.id }] }];
  app.config.agents.policy.classes.watch = { use: ["cloud-test"], deny: [], order: "fixed", strict: false, said: [] };
  const selected = await chooseAI(app, { scope: policyScope(app, "heartbeat"), scene: "tasks", task: "只读巡检", who: "heartbeat", current: enabled, protectedCommands: true });
  expect(selected?.order[0].id).toBe(profile.id);
  const write = await chooseAI(app, { scope: policyScope(app, "heartbeat"), scene: "tasks", task: "执行需要审批的写操作", who: "heartbeat", current: enabled, protectedCommands: true, protectedCommandWrite: true });
  expect(write?.order.some(p => p.transport === "doubao")).toBe(false);
});
