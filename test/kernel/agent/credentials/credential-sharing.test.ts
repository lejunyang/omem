import { posixIt, app, undo, add, until } from "./credentials-fixture.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { failWrites, mysqlPlan, queryPlan } from "../../../db-backends.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { connectionSecrets, listConnections } from "../../../../src/kernel/identity/vault.ts";
import { accountHome, localAccount, ensureAccountHome, withAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { agentProfileSchema, allProfiles } from "../../../../src/core/config.ts";
import { canonical } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { sandboxStatus } from "../../../../src/kernel/agent/run/own-run.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { lendingHolders, recordAccess, selectReadLogin } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { allCredentials, checkCredential, credentialHold, myCredentials, registerCredential, startCredentialLogin, setCredentialSharing, selectedCredential, tickCredentialChecks } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { requireCredential, retireCredentialPlugin } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { loadPlugins, setPluginEnabled, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { codeHash, setTrust, trustState } from "../../../../src/kernel/modules/plugins/trust.ts";

it("登录文件（stateFiles）只建所在目录，以前建错的空目录准备账号目录时删掉", async () => {
  await add({ provides: { backends: ["traex"], commands: [{ name: "acme", state: [".acme/data"], stateFiles: [".acme-auth/auth.json", "top.json"] }] } });
  const home = accountHome(app, "ann");
  // Before the fix: the file was made as a folder (EISDIR for the tool); one with something in it is not ours to remove.
  for (const dir of [".acme-auth/auth.json", "top.json"]) mkdirSync(join(home, dir), { recursive: true });
  await ensureAccountHome(app, "ann");
  expect(existsSync(join(home, ".acme/data"))).toBe(true);
  expect(existsSync(join(home, ".acme-auth"))).toBe(true);
  expect(existsSync(join(home, ".acme-auth/auth.json"))).toBe(false);
  expect(existsSync(join(home, "top.json"))).toBe(false);
  writeFileSync(join(home, ".acme-auth/auth.json"), "{}");
  mkdirSync(join(home, "top.json")); writeFileSync(join(home, "top.json", "kept"), "x");
  await ensureAccountHome(app, "ann");
  expect(readFileSync(join(home, ".acme-auth/auth.json"), "utf8")).toBe("{}");
  expect(existsSync(join(home, "top.json", "kept"))).toBe(true);
  // A login file is still a login path: hidden from the owner's sandbox like the folders.
  expect((await sandboxStatus(app)).defaults.hidden).toContain(canonical(join(homedir(), ".acme-auth/auth.json")));
  await expect(() => registerCredential("bad", { id: "sso", name: "坏路径", login: async () => ({ user: "a" }), provides: { commands: [{ name: "x", stateFiles: ["../secrets.json"] }] } }, () => ({}), app)).rejects.toThrow();
});
it("插件的凭据没注册上时（代码加载失败、待重新信任），它以前声明的登录路径照样遮住；本人删掉插件才放开", async () => {
  const hidden = async () => (await sandboxStatus(app)).defaults.hidden;
  const login = canonical(join(homedir(), ".acme/data")), file = canonical(join(homedir(), ".acme-auth/auth.json"));
  const drop = await registerCredential("sample", { id: "sso", name: "示例授权", login: async () => ({ user: "a" }),
    provides: { commands: [{ name: "acme", state: [".acme/data"], stateFiles: [".acme-auth/auth.json"] }] } }, () => ({}), app);
  expect(await hidden()).toEqual(expect.arrayContaining([login, file]));
  // The plugin's new code fails to load: its credential is gone from this process, the gate with it.
  drop();
  expect(requireCredential.bind(null, "sample:sso")).toThrow();
  expect(await hidden()).toEqual(expect.arrayContaining([login, file]));
  // A member's account folder still masks them.
  expect((await localAccount(app, "ann", "traex")).masked)
    .toEqual(expect.arrayContaining([join(accountHome(app, "ann"), ".acme/data"), join(accountHome(app, "ann"), ".acme-auth/auth.json")]));
  // The owner removed the plugin: let go. Loading it again holds them again.
  await retireCredentialPlugin(app, "sample");
  expect(await hidden()).not.toContain(login);
  expect(await hidden()).not.toContain(file);
  undo.push(await registerCredential("sample", { id: "sso", name: "示例授权", login: async () => ({ user: "a" }),
    provides: { commands: [{ name: "acme", state: [".acme/data"] }] } }, () => ({}), app));
  undo.pop()!();
  expect(await hidden()).toContain(login);
});
it("凭据清单返回出借方式和至多 200 位可选成员，仅含 id 和显示名", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  await add();
  app.config.credentials.lending = "confirm";
  await run(app.db, "insert into users(id,name,role,created_at,kind,status,disabled_at) values " +
    "('paused','停用','member','0','person','active','1'),('waiting','待批准','member','0','person','pending',null),('bot','服务','member','0','service','active',null)");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
    const list = async () => (await server.inject({ url: "/api/credentials", headers })).json();
    const initial = await list();
    expect(initial).toMatchObject({ lending: "confirm", credentials: [{ supplied: false }] });
    expect(initial.candidates).toEqual([{ id: "bob", name: "成员 B" }]);
    expect((await server.inject({ url: "/api/users", headers })).statusCode).toBe(403);
    const bot = { authorization: "Bearer " + await createApiToken(app, "bot") };
    const botList = (await server.inject({ url: "/api/credentials", headers: bot })).json();
    expect(botList.candidates).toEqual([]);
    expect(botList).not.toHaveProperty("lending");
    expect((await server.inject({ url: "/api/settings", headers: bot })).statusCode).toBe(403);
    await run(app.db, `with recursive n(i) as (values(1) union all select i+1 from n where i<200)
      insert into users(id,name,role,created_at) select 'member-'||i,'成员 '||i,'member','0' from n`);
    app.config.credentials.lending = "off";
    const next = await list();
    expect(next.lending).toBe("off");
    expect(next.candidates).toHaveLength(200);
  } finally { await server.close(); }
});

it("观察者可读自己的凭据清单，出借策略和候选成员对其隐藏", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  await add();
  await run(app.db, "update users set role='observer' where id='ann'");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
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
  await add({ provides: { commands: [{ name: "demo", install: [relative, privateDir] }] } });
  setSandboxSupportForTests({ ok: false, reason: "spawn " + privateDir + " ENOENT" });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
    const res = await server.inject({ url: "/api/credentials", headers });
    expect(res.json().credentials[0]).toMatchObject({ missingInstall: [relative], missingInstallCount: 2, login: false });
    expect(res.body).not.toContain(basename(privateDir));
  } finally { await server.close(); }
});

it("成员可读出借的几项设置，授予安全区域编辑权限后也只能由本人改", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
    const policy = { credentials: { lending: "confirm", ownerFallback: true, ownerGit: false, confirm: { inviteAsOwner: true } }, agents: { accountsDefault: "own" } };
    expect((await server.inject({ method: "PUT", url: "/api/settings", payload: policy })).statusCode).toBe(200);
    for (const url of ["/api/settings", "/api/settings?section=security"]) {
      const res = await server.inject({ url, headers });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ config: policy });
    }
    expect((await server.inject({ url: "/api/settings?section=system", headers })).statusCode).toBe(403);
    for (const action of ["view", "edit"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('ann',?,'global','','allow','0','owner')", "settings.security." + action);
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

it("凭据声明拒绝错误 readOnly/resource/outcomes，保存声明且查询走索引", async () => {
  const def = await add();
  expect((await one<{declaration:string}>(app.db, "select declaration from credential_kinds"))?.declaration).toContain("db:{option.instance}");
  await expect(() => registerCredential("invalid", { ...def, provides: { commands: [{ name: "x", readOnly: [{ subcommand: 1 } as never] }] } })).rejects.toThrow();
  const sql = "select * from credential_holds where kind=? and state='logged-in' order by last_used_at desc limit 32";
  const mysql = await mysqlPlan(app.db, sql, ["sample:sso"]);
  if (mysql) expect(mysql.possible, JSON.stringify(mysql.rows)).toContain("credential_lenders");
  else {
    const plan = await queryPlan(app.db, sql, ["sample:sso"], ["credential_lenders"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("credential_lenders");
  }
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
  expect((await myCredentials(app, "ann")).credentials.map(c => c.kind)).toEqual(["credprobe:sso"]);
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
  expect(await choose()).toBe(profile);
  await createUser(app, { id: "cora", name: "成员 C" });
  await add({ check: async ctx => ({ state: "ok", user: ctx.userId }) });
  const kind = "sample:sso";
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  for (const id of ["bob", "cora"]) {
    await startCredentialLogin(app, id, kind);
    await until(async () => (await credentialHold(app, id, kind)).state === "logged-in");
    await setCredentialSharing(app, id, kind, { scope: "members", members: ["ann"] });
  }
  await credentialSucceeded(app, await choose("cora"));
  expect((await credentialHold(app, "bob", kind)).lastUsedAt).toBeUndefined();
  expect((await credentialHold(app, "cora", kind)).lastUsedAt).toBeDefined();
  expect(await selectReadLogin(app, "ann", kind)).toBe("cora");
  const borrowed = await choose();
  expect(accountOf(borrowed)).toMatchObject({ userId: "cora", home: accountHome(app, "cora") });
  const runId = (await createRun(app, { kind: "ask", userId: "ann", title: "测试出借" })).id;
  await recordIsolation(app, runId, "ann", borrowed);
  expect(JSON.stringify(await runEvents(app, runId))).toContain("sample:sso");
  expect(await one(app.db, "select actor from audit_events where action='credentials.borrow'")).toEqual({ actor: "ann" });
  await setCredentialSharing(app, "owner", kind, { scope: "all" });
  await checkCredential(app, "owner", kind);
  expect(selectedCredential(await choose())?.holder).toBe("owner");
  expect(await selectReadLogin(app, "ann", kind)).toBe("owner");
  const candidates = async () => (await lendingHolders(app, "ann", kind, "db:sample")).map(row => row.id);
  expect(await candidates()).toEqual(["owner", "cora", "bob"]);
  await recordAccess(app, kind, "db:sample", "bob", true, runId);
  expect(await candidates()).toEqual(["bob", "owner", "cora"]);
  await recordAccess(app, kind, "db:sample", "bob", false, runId);
  expect(await candidates()).toEqual(["owner", "cora"]);
  app.config.agents.accountIsolation = "require";
  expect(selectedCredential(await choose())?.holder).toBe("cora");
  app.config.agents.accountIsolation = "prefer";
  app.config.agents.accountsDefault = "own";
  await expect(() => choose()).rejects.toThrow(/只能用自己/);
  app.config.agents.accounts.traex = "owner";
  expect(selectedCredential(await choose())?.holder).toBe("owner");
  for (const mode of ["confirm", "off"] as const) {
    app.config.credentials.lending = mode;
    await expect(() => choose()).rejects.toThrow(/没有可用的登录/);
    await expect(() => recordIsolation(app, runId, "ann", borrowed)).rejects.toThrow(/出借设置/);
  }
  await startCredentialLogin(app, "ann", kind);
  await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
  expect(selectedCredential(await choose())?.holder).toBe("ann");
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
  await add({ provides: { backends: ["fixture"] }, provide: undefined });
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
  const thread = await createThread(app, { channel: "web", userId: "ann", spaceId: personalSpaceId("ann"), settings: { profile: "fixture" } });
  const backend = vi.spyOn(cli, "runCli").mockResolvedValue({ text: "完成", agent: "fixture", sessionId: "session-test", stopReason: "end_turn" });
  const turn = async () => threadTurn({ app, run: await createRun(app, { kind: "ask", userId: "ann", title: "续接", lane: thread.id }),
    signal: new AbortController().signal, event() {}, output() {} }, thread.id, [], "ann", "测试消息");
  try {
    expect((await turn()).mode).toBe("fresh");
    backend.mockClear();
    await failWrites(app.db, "credential_holds", "update of last_used_at", "recency unavailable");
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
  await createUser(app, { id: "cora", name: "成员 C" });
  const kind = "sample:sso";
  await add({ provides: { backends: ["fixture"] }, provide: undefined });
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  for (const id of ["bob", "cora"]) {
    await startCredentialLogin(app, id, kind);
    await until(async () => (await credentialHold(app, id, kind)).state === "logged-in");
    await setCredentialSharing(app, id, kind, { scope: "all" });
  }
  const thread = await createThread(app, { channel: "web", userId: "ann", spaceId: personalSpaceId("ann"), settings: { profile: "fixture" } });
  const open = vi.spyOn(acp, "openAcp").mockImplementation(async (profile, req) => {
    const holder = selectedCredential(profile)!.holder;
    return { sessionId: "session-" + holder, agent: "fixture", resumed: !!req.resumeSessionId, system: false, alive: () => true,
      close() {}, async discard() {}, steer: async () => "idle",
      async prompt() {
        if (holder === "bob" && req.resumeSessionId) {
          await setCredentialSharing(app, holder, kind, { scope: "self" });
          throw new Error("会话已失效");
        }
        return { text: holder, stopReason: "end_turn", agent: "fixture" };
      },
    };
  });
  const retire = vi.spyOn(dispatch, "retireSession").mockResolvedValue();
  const turn = async () => threadTurn({ app, run: await createRun(app, { kind: "ask", userId: "ann", title: "测试出借", lane: thread.id }),
    signal: new AbortController().signal, event() {}, output() {} }, thread.id, [], "ann", "测试消息");
  try {
    expect(await turn()).toMatchObject({ text: "bob", mode: "fresh" });
    const firstUse = (await credentialHold(app, "bob", kind)).lastUsedAt;
    expect(firstUse).toBeTruthy();
    expect(await turn()).toMatchObject({ text: "cora", mode: "fresh" });
    expect((await credentialHold(app, "bob", kind)).lastUsedAt).toBe(firstUse);
    expect((await credentialHold(app, "cora", kind)).lastUsedAt).toBeTruthy();
    expect((await getThread(app, thread.id)).agentProfile).toContain("|acct:cora");
    expect(await all(app.db, "select json_extract(detail,'$.holder') as holder from audit_events where action='credentials.borrow' order by rowid"))
      .toEqual([{ holder: "bob" }, { holder: "bob" }, { holder: "cora" }]);
    expect(await turn()).toMatchObject({ text: "cora", mode: "resumed" });
    expect(open).toHaveBeenCalledTimes(4);
  } finally { await releaseThreadSession(thread.id); open.mockRestore(); retire.mockRestore(); }
});

posixIt("网页与机器人首次入口只发一次清单，成员只能管理自己的凭据", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const { createApiToken } = await import("../../../../src/core/users.ts");
  const { createLoginLink } = await import("../../../../src/kernel/identity/login/login.ts");
  const { answerFromChannel } = await import("../../../../src/kernel/channels/common.ts");
  await add({ required: false });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
    const base = "/api/credentials", path = base + "/sample:sso";
    await server.inject({ method: "POST", url: "/api/auth/link/" + await createLoginLink(app, "ann", "cli") });
    for (const id of ["ann", "bob", "bob"]) {
      await answerFromChannel(app, { channel: "telegram", chatId: id, userId: id, text: "/whoami" });
    }
    expect(await all(app.db, "select user_id from notifications where title='接入清单' and body like '%可选%' order by user_id"))
      .toEqual([{ user_id: "ann" }, { user_id: "bob" }]);
    expect((await server.inject({ method: "POST", url: path + "/login", headers, payload: { userId: "bob" } })).statusCode).toBe(200);
    await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
    expect((await credentialHold(app, "bob", "sample:sso")).state).toBe("none");
    expect((await server.inject({ url: base, headers })).json().credentials[0].user).toBe("ann@example.test");
    expect((await server.inject({ method: "PUT", url: path + "/sharing", headers, payload: { scope: "all" } })).statusCode).toBe(200);
    expect((await server.inject({ url: base + "/all", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: base + "/ann/sample:sso", headers })).statusCode).toBe(403);
    expect((await server.inject({ url: base + "/all" })).json().people[0].credentials[0].sharing.scope).toBe("all");
    expect((await server.inject({ method: "DELETE", url: base + "/ann/sample:sso" })).statusCode).toBe(200);
    expect((await credentialHold(app, "ann", "sample:sso")).state).toBe("none");
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('ann','settings.security.edit','global','','allow','0','owner','0')");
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
  await add({ async check(ctx) { await ctx.secret.set("changed"); return { state: "ok" }; } });
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
  await checkCredential(app, "ann", "sample:sso");
  await checkCredential(app, "ann", "sample:sso");
  const c = (await listConnections(app, "ann"))[0];
  expect((await connectionSecrets(app, c.id))?.accessToken).toBe("fixture-secret-ann");
  expect(await all(app.db, "select id from notifications where user_id='ann' and title like '%检查失败%'")).toHaveLength(1);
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
    expect((await myCredentials(app, "ann")).credentials).toHaveLength(0);
    await trustPlugin(app, "credprobe", "inprocess");
    expect((await myCredentials(app, "ann")).credentials[0].kind).toBe("credprobe:demo");
  } finally { vi.unstubAllEnvs(); }
});

it.runIf(process.platform === "win32")("Windows 上登记带状态和安装目录的凭据不抛错（那里不挂载目录）", async () => {
  await add({ provides: { backends: ["traex"], commands: [{ name: "acme", state: [".acme/data"], install: ["~/.local/share/acme"] }] } as CredentialDef["provides"] });
  expect(await one(app.db, "select kind from credential_kinds where kind = ?", "sample:sso")).toBeTruthy();
  await expect(() => add({ id: "bad", provides: { backends: [], commands: [{ name: "acme", state: ["../escape"] }] } as CredentialDef["provides"] })).rejects.toThrow(/相对 HOME/);
});

it("本人那份没检查过或检查出错时照旧借本机登录；检查明确说没登录才不借；插件重新登记后下一轮重查", async () => {
  const kind = "sample:sso";
  const profile = allProfiles(app.config).find(p => p.id === "traex")!;
  const choose = async () => selectedCredential(await withAccount(app, "ann", profile));
  async function expectOwnerView(state: "unknown" | "none" | "expired", error?: string) {
    const expected = { state, machine: true, error };
    expect((await myCredentials(app, "owner")).credentials.find(c => c.kind === kind)).toMatchObject(expected);
    const owner = (await allCredentials(app)).people.find(p => p.userId === "owner");
    expect(owner?.credentials.find(c => c.kind === kind)).toMatchObject(expected);
  }
  await add({ async check() { throw new Error("插件内部错误"); } });
  await expectOwnerView("unknown");
  expect((await myCredentials(app, "ann")).credentials[0].state).toBe("none");
  expect(await choose()).toMatchObject({ holder: "owner", kind });
  await tickCredentialChecks(app);
  await checkCredential(app, "owner", kind);
  expect(await credentialHold(app, "owner", kind)).toMatchObject({ state: "none", error: "检查失败，请稍后重试" });
  await expectOwnerView("unknown", "检查失败，请稍后重试");
  expect(await all(app.db, "select id from notifications where user_id='owner' and title like '%检查失败%'")).toHaveLength(1);
  expect(await choose()).toMatchObject({ holder: "owner", kind });

  for (const fn of undo.splice(0)) fn();
  const check = vi.fn<NonNullable<CredentialDef["check"]>>().mockResolvedValue({ state: "missing" });
  await add({ check });
  await tickCredentialChecks(app);
  expect(check).toHaveBeenCalledOnce();
  for (const state of ["missing", "expired"] as const) {
    const displayState = state === "missing" ? "none" : "expired";
    check.mockResolvedValueOnce({ state });
    await checkCredential(app, "owner", kind);
    await expectOwnerView(displayState);
    await expect(() => choose()).rejects.toThrow(/没有可用的登录/);
    check.mockRejectedValueOnce(new Error("示例错误"));
    await checkCredential(app, "owner", kind);
    await expectOwnerView(displayState, "检查失败，请稍后重试");
    expect(await credentialHold(app, "owner", kind)).toMatchObject({ state, error: "检查失败，请稍后重试" });
    await expect(() => choose()).rejects.toThrow(/没有可用的登录/);
  }
});
