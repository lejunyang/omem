import { posixIt, app, undo, add, until } from "./credentials-fixture.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { queryPlan } from "../../../db-backends.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { connectionSecrets, listConnections } from "../../../../src/kernel/identity/vault.ts";
import { accountHome, localAccount, ensureAccountHome, withAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { agentProfileSchema, allProfiles } from "../../../../src/core/config.ts";
import { canonical } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { sandboxStatus } from "../../../../src/kernel/agent/run/own-run.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { allCredentials, checkCredential, credentialHold, myCredentials, registerCredential, startCredentialLogin, setCredentialSharing, selectedCredential, tickCredentialChecks } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { requireCredential, retireCredentialPlugin } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { loadPlugins, setPluginEnabled, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { codeHash, setTrust, trustState } from "../../../../src/kernel/modules/plugins/trust.ts";

it("登录文件（stateFiles）只建所在目录，以前建错的空目录准备账号目录时删掉", () => {
  add({ provides: { backends: ["traex"], commands: [{ name: "acme", state: [".acme/data"], stateFiles: [".acme-auth/auth.json", "top.json"] }] } });
  const home = accountHome(app, "ann");
  // Before the fix: the file was made as a folder (EISDIR for the tool); one with something in it is not ours to remove.
  for (const dir of [".acme-auth/auth.json", "top.json"]) mkdirSync(join(home, dir), { recursive: true });
  ensureAccountHome(app, "ann");
  expect(existsSync(join(home, ".acme/data"))).toBe(true);
  expect(existsSync(join(home, ".acme-auth"))).toBe(true);
  expect(existsSync(join(home, ".acme-auth/auth.json"))).toBe(false);
  expect(existsSync(join(home, "top.json"))).toBe(false);
  writeFileSync(join(home, ".acme-auth/auth.json"), "{}");
  mkdirSync(join(home, "top.json")); writeFileSync(join(home, "top.json", "kept"), "x");
  ensureAccountHome(app, "ann");
  expect(readFileSync(join(home, ".acme-auth/auth.json"), "utf8")).toBe("{}");
  expect(existsSync(join(home, "top.json", "kept"))).toBe(true);
  // A login file is still a login path: hidden from the owner's sandbox like the folders.
  expect(sandboxStatus(app).defaults.hidden).toContain(canonical(join(homedir(), ".acme-auth/auth.json")));
  expect(() => registerCredential("bad", { id: "sso", name: "坏路径", login: async () => ({ user: "a" }), provides: { commands: [{ name: "x", stateFiles: ["../secrets.json"] }] } }, () => ({}), app)).toThrow();
});
it("插件的凭据没注册上时（代码加载失败、待重新信任），它以前声明的登录路径照样遮住；本人删掉插件才放开", () => {
  const hidden = () => sandboxStatus(app).defaults.hidden;
  const login = canonical(join(homedir(), ".acme/data")), file = canonical(join(homedir(), ".acme-auth/auth.json"));
  const drop = registerCredential("sample", { id: "sso", name: "示例授权", login: async () => ({ user: "a" }),
    provides: { commands: [{ name: "acme", state: [".acme/data"], stateFiles: [".acme-auth/auth.json"] }] } }, () => ({}), app);
  expect(hidden()).toEqual(expect.arrayContaining([login, file]));
  // The plugin's new code fails to load: its credential is gone from this process, the gate with it.
  drop();
  expect(requireCredential.bind(null, "sample:sso")).toThrow();
  expect(hidden()).toEqual(expect.arrayContaining([login, file]));
  // A member's account folder still masks them.
  expect(localAccount(app, "ann", "traex").masked)
    .toEqual(expect.arrayContaining([join(accountHome(app, "ann"), ".acme/data"), join(accountHome(app, "ann"), ".acme-auth/auth.json")]));
  // The owner removed the plugin: let go. Loading it again holds them again.
  retireCredentialPlugin(app, "sample");
  expect(hidden()).not.toContain(login);
  expect(hidden()).not.toContain(file);
  undo.push(registerCredential("sample", { id: "sso", name: "示例授权", login: async () => ({ user: "a" }),
    provides: { commands: [{ name: "acme", state: [".acme/data"] }] } }, () => ({}), app));
  undo.pop()!();
  expect(hidden()).toContain(login);
});
it("凭据清单返回出借方式和至多 200 位可选成员，仅含 id 和显示名", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  add();
  app.config.credentials.lending = "confirm";
  run(app.db, "insert into users(id,name,role,created_at,kind,status,disabled_at) values " +
    "('paused','停用','member','0','person','active','1'),('waiting','待批准','member','0','person','pending',null),('bot','服务','member','0','service','active',null)");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, "ann") };
    const list = async () => (await server.inject({ url: "/api/credentials", headers })).json();
    const initial = await list();
    expect(initial).toMatchObject({ lending: "confirm", credentials: [{ supplied: false }] });
    expect(initial.candidates).toEqual([{ id: "bob", name: "成员 B" }]);
    expect((await server.inject({ url: "/api/users", headers })).statusCode).toBe(403);
    const bot = { authorization: "Bearer " + createApiToken(app, "bot") };
    const botList = (await server.inject({ url: "/api/credentials", headers: bot })).json();
    expect(botList.candidates).toEqual([]);
    expect(botList).not.toHaveProperty("lending");
    expect((await server.inject({ url: "/api/settings", headers: bot })).statusCode).toBe(403);
    run(app.db, `with recursive n(i) as (values(1) union all select i+1 from n where i<200)
      insert into users(id,name,role,created_at) select 'member-'||i,'成员 '||i,'member','0' from n`);
    app.config.credentials.lending = "off";
    const next = await list();
    expect(next.lending).toBe("off");
    expect(next.candidates).toHaveLength(200);
  } finally { await server.close(); }
});

it("观察者可读自己的凭据清单，出借策略和候选成员对其隐藏", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  add();
  run(app.db, "update users set role='observer' where id='ann'");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, "ann") };
    const res = await server.inject({ url: "/api/credentials", headers });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(list).toMatchObject({ credentials: [{ kind: "sample:sso" }], candidates: [] });
    expect(list).not.toHaveProperty("lending");
    expect((await server.inject({ url: "/api/settings?section=security", headers })).statusCode).toBe(403);
  } finally { await server.close(); }
});

it("清单只显示 HOME 相对的安装声明，绝对路径只计入缺失数量", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const privateDir = join(tmpdir(), "fixture-private-" + basename(app.home));
  const relative = "~/.fixture-install-missing";
  add({ provides: { commands: [{ name: "demo", install: [relative, privateDir] }] } });
  setSandboxSupportForTests({ ok: false, reason: "spawn " + privateDir + " ENOENT" });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, "ann") };
    const res = await server.inject({ url: "/api/credentials", headers });
    expect(res.json().credentials[0]).toMatchObject({ missingInstall: [relative], missingInstallCount: 2, login: false });
    expect(res.body).not.toContain(basename(privateDir));
  } finally { await server.close(); }
});

it("成员可读出借的几项设置，授予安全区域编辑权限后也只能由本人改", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, "ann") };
    const policy = { credentials: { lending: "confirm", ownerFallback: true, ownerGit: false, confirm: { inviteAsOwner: true } }, agents: { accountsDefault: "own" } };
    expect((await server.inject({ method: "PUT", url: "/api/settings", payload: policy })).statusCode).toBe(200);
    for (const url of ["/api/settings", "/api/settings?section=security"]) {
      const res = await server.inject({ url, headers });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ config: policy });
    }
    expect((await server.inject({ url: "/api/settings?section=system", headers })).statusCode).toBe(403);
    for (const action of ["view", "edit"])
      run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('ann',?,'global','','allow','0','owner')", "settings.security." + action);
    const config = (await server.inject({ url: "/api/settings?section=security", headers })).json().config;
    expect(config).toMatchObject(policy);
    expect(config.credentials).toEqual(policy.credentials);
    for (const key of ["security", "approvals", "agents.ownSandbox", "agents.fullAccess", "token"]) expect(config).not.toHaveProperty(key);
    for (const payload of [
      { credentials: { ...policy.credentials, lending: "off" } },
      { credentials: { ...policy.credentials, confirm: { inviteAsOwner: false } } },
      { agents: { accountsDefault: "owner" } },
    ])
      expect((await server.inject({ method: "PUT", url: "/api/settings", headers, payload })).statusCode).toBe(403);
  } finally { await server.close(); }
});

it("凭据声明拒绝错误 readOnly/resource/outcomes，保存声明且查询走索引", () => {
  const def = add();
  expect(one<{declaration:string}>(app.db, "select declaration from credential_kinds")?.declaration).toContain("db:{option.instance}");
  expect(() => registerCredential("invalid", { ...def, provides: { commands: [{ name: "x", readOnly: [{ subcommand: 1 } as never] }] } })).toThrow();
  const plan = queryPlan(app.db, "select * from credential_holds where kind=? and state='logged-in' order by last_used_at desc limit 32", ["sample:sso"], ["credential_lenders"]);
  if (plan.sqlite !== null) expect(plan.sqlite).toContain("credential_lenders");
});
it("插件必须声明权限并信任进程内运行；隔离方式解释原因", async () => {
  const make = (id: string, permission: boolean) => {
    const dir = join(app.home, "plugins", id); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), `id: ${id}\nname: 示例插件\npermissions:\n  credential: ${permission}\n`);
    writeFileSync(join(dir, "server.mjs"), `export default api => api.credential({ id: "sso", name: "示例授权", provides: {}, async login(ctx, show) { return {user: "demo"} } });`);
    return dir;
  };
  const dir = make("credprobe", true); make("nodecl", false);
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await expect(trustPlugin(app, "nodecl", "inprocess")).rejects.toThrow(/permissions.credential/);
  await expect(trustPlugin(app, "credprobe", "isolated")).rejects.toThrow(/凭据.*omem/);
  await trustPlugin(app, "credprobe", "inprocess");
  expect(myCredentials(app, "ann").credentials.map(c => c.kind)).toEqual(["credprobe:sso"]);
  setTrust(app, "credprobe", dir, "inprocess", true, undefined, false, [], undefined, true);
  expect(trustState(app, "credprobe", dir, true, undefined, false, [], undefined, true)).toBe("trusted");
  writeFileSync(join(dir, "server.mjs"), "export default () => {};\n");
  expect(trustState(app, "credprobe", dir, true, undefined, false, [], undefined, true)).toBe("changed");
  expect(codeHash(dir)).toBeTruthy();
});

posixIt("出借按自己、本人、最近使用的成员选，逐后端覆盖全局规则", async () => {
  const { withAccount } = await import("../../../../src/kernel/agent/accounts/accounts.ts");
  const { credentialSucceeded, selectedCredential, setCredentialSharing } = await import("../../../../src/kernel/agent/credentials/credentials.ts");
  const { accountOf } = await import("../../../../src/kernel/agent/sandbox/sandbox.ts");
  const { recordIsolation } = await import("../../../../src/kernel/agent/run/runner.ts");
  const { createRun, runEvents } = await import("../../../../src/kernel/agent/run/runs.ts");
  const profile = allProfiles(app.config).find(p => p.id === "traex")!;
  const choose = (id = "ann") => withAccount(app, id, profile);
  expect(choose()).toBe(profile);
  createUser(app, { id: "cora", name: "成员 C" });
  add({ check: async ctx => ({ state: "ok", user: ctx.userId }) });
  const kind = "sample:sso";
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  for (const id of ["bob", "cora"]) {
    await startCredentialLogin(app, id, kind);
    await until(() => credentialHold(app, id, kind).state === "logged-in");
    setCredentialSharing(app, id, kind, { scope: "members", members: ["ann"] });
  }
  credentialSucceeded(app, choose("cora"));
  const borrowed = choose();
  expect(accountOf(borrowed)).toMatchObject({ userId: "cora", home: accountHome(app, "cora") });
  const runId = createRun(app, { kind: "ask", userId: "ann", title: "测试出借" }).id;
  recordIsolation(app, runId, "ann", borrowed);
  expect(JSON.stringify(runEvents(app, runId))).toContain("sample:sso");
  expect(one(app.db, "select actor from audit_events where action='credentials.borrow'")).toEqual({ actor: "ann" });
  setCredentialSharing(app, "owner", kind, { scope: "all" });
  await checkCredential(app, "owner", kind);
  expect(selectedCredential(choose())?.holder).toBe("owner");
  app.config.agents.accountIsolation = "require";
  expect(selectedCredential(choose())?.holder).toBe("cora");
  app.config.agents.accountIsolation = "prefer";
  app.config.agents.accountsDefault = "own";
  expect(() => choose()).toThrow(/只能用自己/);
  app.config.agents.accounts.traex = "owner";
  expect(selectedCredential(choose())?.holder).toBe("owner");
  for (const mode of ["confirm", "off"] as const) {
    app.config.credentials.lending = mode;
    expect(() => choose()).toThrow(/没有可用的登录/);
    expect(() => recordIsolation(app, runId, "ann", borrowed)).toThrow(/出借设置/);
  }
  await startCredentialLogin(app, "ann", kind);
  await until(() => credentialHold(app, "ann", kind).state === "logged-in");
  expect(selectedCredential(choose())?.holder).toBe("ann");
});

posixIt("CLI 续接成功后即使最近使用时间写入失败也只执行一次", async () => {
  const cli = await import("../../../../src/kernel/agent/backends/cli.ts");
  const { threadTurn } = await import("../../../../src/kernel/agent/session/sessions.ts");
  const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
  const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
  const { personalSpaceId } = await import("../../../../src/core/users.ts");
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fixture", transport: "claude-cli", command: process.execPath,
    account: { env: {}, dirs: [".fixture"], owns: [".fixture"] } })];
  add({ provides: { backends: ["fixture"] }, provide: undefined });
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(() => credentialHold(app, "ann", "sample:sso").state === "logged-in");
  const thread = createThread(app, { channel: "web", userId: "ann", spaceId: personalSpaceId("ann"), settings: { profile: "fixture" } });
  const backend = vi.spyOn(cli, "runCli").mockResolvedValue({ text: "完成", agent: "fixture", sessionId: "session-test", stopReason: "end_turn" });
  const turn = () => threadTurn({ app, run: createRun(app, { kind: "ask", userId: "ann", title: "续接", lane: thread.id }),
    signal: new AbortController().signal, event() {}, output() {} }, thread.id, [], "ann", "测试消息");
  try {
    expect((await turn()).mode).toBe("fresh");
    backend.mockClear();
    app.db.exec("create temp trigger fail_recency before update of last_used_at on credential_holds begin select raise(abort,'recency unavailable'); end");
    expect(await turn()).toMatchObject({ text: "完成", mode: "resumed" });
    expect(backend).toHaveBeenCalledTimes(1);
    expect(backend.mock.calls[0][1].resumeSessionId).toBe("session-test");
  } finally { backend.mockRestore(); }
});

posixIt("隔离会话恢复失败换出借人时，启动、审计、最近使用和后续会话都跟随新的持有", async () => {
  const acp = await import("../../../../src/kernel/agent/acp/acp.ts");
  const dispatch = await import("../../../../src/kernel/agent/run/dispatch.ts");
  const { releaseThreadSession, threadTurn } = await import("../../../../src/kernel/agent/session/sessions.ts");
  const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
  const { createThread, getThread } = await import("../../../../src/kernel/agent/session/threads.ts");
  const { personalSpaceId } = await import("../../../../src/core/users.ts");
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fixture", transport: "acp", command: process.execPath,
    account: { env: {}, dirs: [".fixture"], owns: [".fixture"] } })];
  createUser(app, { id: "cora", name: "成员 C" });
  const kind = "sample:sso";
  add({ provides: { backends: ["fixture"] }, provide: undefined });
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  for (const id of ["bob", "cora"]) {
    await startCredentialLogin(app, id, kind);
    await until(() => credentialHold(app, id, kind).state === "logged-in");
    setCredentialSharing(app, id, kind, { scope: "all" });
  }
  const thread = createThread(app, { channel: "web", userId: "ann", spaceId: personalSpaceId("ann"), settings: { profile: "fixture" } });
  const open = vi.spyOn(acp, "openAcp").mockImplementation(async (profile, req) => {
    const holder = selectedCredential(profile)!.holder;
    return { sessionId: "session-" + holder, agent: "fixture", resumed: !!req.resumeSessionId, system: false, alive: () => true,
      close() {}, async discard() {}, steer: async () => "idle",
      async prompt() {
        if (holder === "bob" && req.resumeSessionId) {
          setCredentialSharing(app, holder, kind, { scope: "self" });
          throw new Error("会话已失效");
        }
        return { text: holder, stopReason: "end_turn", agent: "fixture" };
      },
    };
  });
  const retire = vi.spyOn(dispatch, "retireSession").mockResolvedValue();
  const turn = () => threadTurn({ app, run: createRun(app, { kind: "ask", userId: "ann", title: "测试出借", lane: thread.id }),
    signal: new AbortController().signal, event() {}, output() {} }, thread.id, [], "ann", "测试消息");
  try {
    expect(await turn()).toMatchObject({ text: "bob", mode: "fresh" });
    const firstUse = credentialHold(app, "bob", kind).lastUsedAt;
    expect(firstUse).toBeTruthy();
    expect(await turn()).toMatchObject({ text: "cora", mode: "fresh" });
    expect(credentialHold(app, "bob", kind).lastUsedAt).toBe(firstUse);
    expect(credentialHold(app, "cora", kind).lastUsedAt).toBeTruthy();
    expect(getThread(app, thread.id).agentProfile).toContain("|acct:cora");
    expect(all(app.db, "select json_extract(detail,'$.holder') as holder from audit_events where action='credentials.borrow' order by rowid"))
      .toEqual([{ holder: "bob" }, { holder: "bob" }, { holder: "cora" }]);
    expect(await turn()).toMatchObject({ text: "cora", mode: "resumed" });
    expect(open).toHaveBeenCalledTimes(4);
  } finally { releaseThreadSession(thread.id); open.mockRestore(); retire.mockRestore(); }
});

posixIt("网页与机器人首次入口只发一次清单，成员只能管理自己的凭据", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const { createApiToken } = await import("../../../../src/core/users.ts");
  const { createLoginLink } = await import("../../../../src/kernel/identity/login/login.ts");
  const { answerFromChannel } = await import("../../../../src/kernel/channels/common.ts");
  add({ required: false });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, "ann") };
    const base = "/api/credentials", path = base + "/sample:sso";
    await server.inject({ method: "POST", url: "/api/auth/link/" + createLoginLink(app, "ann", "cli") });
    for (const id of ["ann", "bob", "bob"]) {
      await answerFromChannel(app, { channel: "telegram", chatId: id, userId: id, text: "/whoami" });
    }
    expect(all(app.db, "select user_id from notifications where title='接入清单' and body like '%可选%' order by user_id"))
      .toEqual([{ user_id: "ann" }, { user_id: "bob" }]);
    expect((await server.inject({ method: "POST", url: path + "/login", headers, payload: { userId: "bob" } })).statusCode).toBe(200);
    await until(() => credentialHold(app, "ann", "sample:sso").state === "logged-in");
    expect(credentialHold(app, "bob", "sample:sso").state).toBe("none");
    expect((await server.inject({ url: base, headers })).json().credentials[0].user).toBe("ann@example.test");
    expect((await server.inject({ method: "PUT", url: path + "/sharing", headers, payload: { scope: "all" } })).statusCode).toBe(200);
    expect((await server.inject({ url: base + "/all", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: base + "/ann/sample:sso", headers })).statusCode).toBe(403);
    expect((await server.inject({ url: base + "/all" })).json().people[0].credentials[0].sharing.scope).toBe("all");
    expect((await server.inject({ method: "DELETE", url: base + "/ann/sample:sso" })).statusCode).toBe(200);
    expect(credentialHold(app, "ann", "sample:sso").state).toBe("none");
    run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('ann','settings.security.edit','global','','allow','0','owner','0')");
    for (const payload of [{ agents: { accountsDefault: "own" } }, { credentials: { lending: "off" } }]) {
      expect((await server.inject({ method: "PUT", url: "/api/settings", headers, payload })).statusCode).toBe(403);
      expect((await server.inject({ method: "PUT", url: "/api/settings", payload })).statusCode).toBe(200);
    }
    const config = (await server.inject({ url: "/api/settings?section=security" })).json().config;
    expect(config.agents.accountsDefault).toBe("own");
    expect(config.credentials.lending).toBe("off");
  } finally { await server.close(); }
});

posixIt("成员的每日检查只能读取秘密，检查失败当天只提醒一次", async () => {
  add({ async check(ctx) { await ctx.secret.set("changed"); return { state: "ok" }; } });
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(() => credentialHold(app, "ann", "sample:sso").state === "logged-in");
  await checkCredential(app, "ann", "sample:sso");
  await checkCredential(app, "ann", "sample:sso");
  const c = listConnections(app, "ann")[0];
  expect(connectionSecrets(app, c.id)?.accessToken).toBe("fixture-secret-ann");
  expect(all(app.db, "select id from notifications where user_id='ann' and title like '%检查失败%'")).toHaveLength(1);
});

it("同一份插件代码登记的安装和状态声明改变时需要重新确认", async () => {
  const dir = join(app.home, "plugins", "credprobe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: credprobe\nname: 示例插件\npermissions:\n  credential: true\n");
  writeFileSync(join(dir, "server.mjs"), `export default api => api.credential({
    id: "demo", name: "示例", provides: { commands: [{name: "demo", state: [process.env.FIXTURE_CREDENTIAL_STATE]}] },
    async login() { return {user:"demo"} }
  });`);
  vi.stubEnv("FIXTURE_CREDENTIAL_STATE", ".demo-a");
  try {
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
    await trustPlugin(app, "credprobe", "inprocess");
    await setPluginEnabled(app, "credprobe", false);
    vi.stubEnv("FIXTURE_CREDENTIAL_STATE", ".demo-b");
    expect((await setPluginEnabled(app, "credprobe", true)).trust).toBe("changed");
    expect(myCredentials(app, "ann").credentials).toHaveLength(0);
    await trustPlugin(app, "credprobe", "inprocess");
    expect(myCredentials(app, "ann").credentials[0].kind).toBe("credprobe:demo");
  } finally { vi.unstubAllEnvs(); }
});

it.runIf(process.platform === "win32")("Windows 上登记带状态和安装目录的凭据不抛错（那里不挂载目录）", () => {
  add({ provides: { backends: ["traex"], commands: [{ name: "acme", state: [".acme/data"], install: ["~/.local/share/acme"] }] } as CredentialDef["provides"] });
  expect(one(app.db, "select kind from credential_kinds where kind = ?", "sample:sso")).toBeTruthy();
  expect(() => add({ id: "bad", provides: { backends: [], commands: [{ name: "acme", state: ["../escape"] }] } as CredentialDef["provides"] })).toThrow(/相对 HOME/);
});

it("本人那份没检查过或检查出错时照旧借本机登录；检查明确说没登录才不借；插件重新登记后下一轮重查", async () => {
  const kind = "sample:sso";
  const profile = allProfiles(app.config).find(p => p.id === "traex")!;
  const choose = () => selectedCredential(withAccount(app, "ann", profile));
  function expectOwnerView(state: "unknown" | "none" | "expired", error?: string) {
    const expected = { state, machine: true, error };
    expect(myCredentials(app, "owner").credentials.find(c => c.kind === kind)).toMatchObject(expected);
    const owner = allCredentials(app).people.find(p => p.userId === "owner");
    expect(owner?.credentials.find(c => c.kind === kind)).toMatchObject(expected);
  }
  add({ async check() { throw new Error("插件内部错误"); } });
  expectOwnerView("unknown");
  expect(myCredentials(app, "ann").credentials[0].state).toBe("none");
  expect(choose()).toMatchObject({ holder: "owner", kind });
  await tickCredentialChecks(app);
  await checkCredential(app, "owner", kind);
  expect(credentialHold(app, "owner", kind)).toMatchObject({ state: "none", error: "检查失败，请稍后重试" });
  expectOwnerView("unknown", "检查失败，请稍后重试");
  expect(all(app.db, "select id from notifications where user_id='owner' and title like '%检查失败%'")).toHaveLength(1);
  expect(choose()).toMatchObject({ holder: "owner", kind });

  for (const fn of undo.splice(0)) fn();
  const check = vi.fn<NonNullable<CredentialDef["check"]>>().mockResolvedValue({ state: "missing" });
  add({ check });
  await tickCredentialChecks(app);
  expect(check).toHaveBeenCalledOnce();
  for (const state of ["missing", "expired"] as const) {
    const displayState = state === "missing" ? "none" : "expired";
    check.mockResolvedValueOnce({ state });
    await checkCredential(app, "owner", kind);
    expectOwnerView(displayState);
    expect(() => choose()).toThrow(/没有可用的登录/);
    check.mockRejectedValueOnce(new Error("示例错误"));
    await checkCredential(app, "owner", kind);
    expectOwnerView(displayState, "检查失败，请稍后重试");
    expect(credentialHold(app, "owner", kind)).toMatchObject({ state, error: "检查失败，请稍后重试" });
    expect(() => choose()).toThrow(/没有可用的登录/);
  }
});
