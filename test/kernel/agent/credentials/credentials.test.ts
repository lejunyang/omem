import { posixIt, app, undo, add, until, reopen } from "./credentials-fixture.ts";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as queries from "../../../../src/core/db.ts";
import * as grants from "../../../../src/kernel/agent/credentials/browser/grants.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createApiToken } from "../../../../src/core/users.ts";
import { connectionSecrets, listConnections } from "../../../../src/kernel/identity/vault.ts";
import { accountHome, accountState, checkAccount, ensureAccountHome, loggedIn, removeAccount, saveToken, withAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { canonical } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
import { sandboxStatus } from "../../../../src/kernel/agent/run/own-run.ts";
import { allCredentials, checkCredential, credentialHold, credentialInstallDirs, expireCommandCredential, logoutCredential, myCredentials, registerCredential, refreshCredential, startCredentialLogin, setCredentialSharing, selectedCredential, tickCredentialChecks, tickCredentialRefreshes } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { requireCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { forgetPlugin, loadPlugins, setPluginEnabled, trustPlugin, untrustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";

posixIt("SDK 契约、按人持有和 provide：凭据不进库、接口或日志", async () => {
  await add();
  expect(await startCredentialLogin(app, "ann", "sample:sso")).toEqual({ url: "https://auth.example.test/device", code: "TEST-1234" });
  await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
  expect(await loggedIn(app, "ann", "traex")).toBe(true);
  expect(await loggedIn(app, "bob", "traex")).toBe(false);
  expect(JSON.parse(readFileSync(join(accountHome(app, "ann"), ".acme/data/login.json"), "utf8"))).toEqual({ user: "ann" });
  const c = (await listConnections(app, "ann")).find(c => c.provider === "credential:sample:sso")!;
  expect((await connectionSecrets(app, c.id))?.accessToken).toBe("fixture-secret-ann");
  expect(JSON.stringify(await myCredentials(app, "ann"))).not.toContain("fixture-secret");
  expect(JSON.stringify(await all(app.db, "select * from credential_holds"))).not.toContain("fixture-secret");
  expect((await credentialHold(app, "ann", "sample:sso")).sharing.scope).toBe("self");
  await logoutCredential(app, "ann", "sample:sso");
  expect(existsSync(join(accountHome(app, "ann"), ".acme/data/login.json"))).toBe(false);
  expect(await loggedIn(app, "ann", "traex")).toBe(false);
  expect((await listConnections(app, "ann")).some(c => c.provider.startsWith("credential:"))).toBe(false);
});
posixIt("检查凭据供给的后端沿用持有，退出后登录文件和后端登录状态一起消失", async () => {
  const check = vi.fn(async () => ({ state: "ok" as const, user: "demo" }));
  await add({ check, async provide(ctx) {
    mkdirSync(ctx.env.TRAE_HOME, { recursive: true });
    writeFileSync(join(ctx.env.TRAE_HOME, "login"), "demo");
  } });
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
  const file = join(accountHome(app, "ann"), ".trae/login");
  expect(readFileSync(file, "utf8")).toBe("demo");
  expect(await checkAccount(app, "ann", "traex")).toMatchObject({ state: "logged-in", method: "sample:sso", user: "demo" });
  expect(check).toHaveBeenCalledOnce();
  expect((await accountState(app, "ann", "traex")).state).toBe("none");
  await logoutCredential(app, "ann", "sample:sso");
  expect(existsSync(file)).toBe(false);
  expect(await loggedIn(app, "ann", "traex")).toBe(false);
});

posixIt.each([
  { actor: "成员", backendPath: "/api/me/agent-accounts/echo", credentialPath: "/api/credentials/sample:sso" },
  { actor: "本人", backendPath: "/api/agent-accounts/ann/echo", credentialPath: "/api/credentials/ann/sample:sso" },
])("$actor 在凭据有效或检查缺失时退出单个后端均收到 409，整份退出后解除保护", async ({ actor, backendPath, credentialPath }) => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const kind = "sample:sso", home = accountHome(app, "ann");
  const backends = ["echo", "echo-lite"];
  const profiles = backends.map(id => agentProfileSchema.parse({ id, transport: "acp", command: "fixture-backend",
    account: { owns: ["." + id] } }));
  app.config.agents.profiles = profiles;
  const dirs = [".echo", ".echo-lite", ".acme/data"];
  const refresh = vi.fn<NonNullable<CredentialDef["refresh"]>>(async () => ({ expiresAt: Date.now() + 7200_000 }));
  const logout = vi.fn(async () => {});
  const check = vi.fn(async () => ({ state: "missing" as const }));
  await add({ provides: { backends, commands: [{ name: "acme", state: [".acme/data"] }] }, refresh, logout, check,
    async provide(ctx) {
      for (const dir of dirs) {
        mkdirSync(join(ctx.home, dir), { recursive: true });
        writeFileSync(join(ctx.home, dir, "login"), ctx.userId);
      }
    } });
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
  const caller = actor === "成员" ? headers : undefined;
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  try {
    expect((await server.inject({ method: "POST", url: "/api/credentials/" + kind + "/login", headers })).statusCode).toBe(200);
    await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
    await setCredentialSharing(app, "ann", kind, { scope: "members", members: ["bob"] });
    const hold = await credentialHold(app, "ann", kind);
    expect(hold.refreshAt).toEqual(expect.any(Number));
    const accountList = async () => (await server.inject({ url: "/api/me/agent-accounts", headers })).json().backends;
    async function expectAvailable() {
      const accounts = await accountList();
      for (const dir of dirs) expect(readFileSync(join(home, dir, "login"), "utf8")).toBe("ann");
      for (const profile of profiles) {
        expect(accounts).toContainEqual(expect.objectContaining({ id: profile.id, state: "logged-in", method: kind }));
        expect(await loggedIn(app, "ann", profile.id)).toBe(true);
        for (const requester of ["ann", "bob"])
          expect(selectedCredential(await withAccount(app, requester, profile))).toMatchObject({ holder: "ann", kind, requester });
      }
      expect(await credentialHold(app, "ann", kind)).toEqual(hold);
    }
    await expectAvailable();
    const refused = await server.inject({ method: "DELETE", url: backendPath, headers: caller });
    expect(refused.statusCode).toBe(409);
    const { error } = refused.json();
    for (const detail of ["示例授权", kind, ...backends, "acme", "DELETE " + credentialPath]) expect(error).toContain(detail);
    expect(error).not.toContain("fixture-secret");
    expect(logout).not.toHaveBeenCalled();
    await expectAvailable();
    expect(await tickCredentialRefreshes(app, hold.refreshAt)).toBe(1);
    expect(refresh).toHaveBeenCalledOnce();

    expect(await checkAccount(app, "ann", "echo")).toMatchObject({ state: "none", method: kind });
    refresh.mockResolvedValueOnce(null);
    expect(await tickCredentialRefreshes(app, Date.now() + 1000)).toBe(1);
    const credential = async () => (await server.inject({ url: "/api/credentials", headers })).json().credentials[0];
    expect(await credential()).toMatchObject({ state: "expired", supplied: true, checkedAt: expect.any(String) });
    for (const profile of profiles) {
      expect(await loggedIn(app, "ann", profile.id)).toBe(false);
      for (const requester of ["ann", "bob"]) await expect(() => withAccount(app, requester, profile)).rejects.toThrow(/登录/);
    }
    expect(await tickCredentialRefreshes(app, Date.now() + 86400_000)).toBe(0);
    const missing = await server.inject({ method: "DELETE", url: backendPath, headers: caller });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toContain("DELETE " + credentialPath);
    for (const dir of dirs) expect(readFileSync(join(home, dir, "login"), "utf8")).toBe("ann");

    expect((await server.inject({ method: "DELETE", url: credentialPath, headers: caller })).statusCode).toBe(200);
    expect(await credential()).toMatchObject({ state: "none", supplied: false });
    expect(logout).toHaveBeenCalledOnce();
    expect(await credentialHold(app, "ann", kind)).toMatchObject({ state: "none", refreshAt: undefined });
    expect(await tickCredentialRefreshes(app, Date.now() + 86400_000)).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(2);
    const accounts = await accountList();
    for (const dir of dirs) expect(existsSync(join(home, dir, "login"))).toBe(false);
    for (const profile of profiles) {
      expect(accounts).toContainEqual(expect.objectContaining({ id: profile.id, state: "none" }));
      expect(await loggedIn(app, "ann", profile.id)).toBe(false);
      for (const requester of ["ann", "bob"]) await expect(() => withAccount(app, requester, profile)).rejects.toThrow(/登录/);
    }
    await checkCredential(app, "ann", kind);
    expect(await checkAccount(app, "ann", "echo")).toMatchObject({ method: "native", state: "none" });
    expect(check).toHaveBeenCalledOnce();
    expect((await server.inject({ method: "DELETE", url: backendPath, headers: caller })).statusCode).toBe(200);
  } finally { await server.close(); }
});

posixIt("自己的凭据过期会改借有效登录或提示登录，独立的原生令牌仍可用", async () => {
  const backend = "fixture", kind = "sample:sso";
  const profile = agentProfileSchema.parse({ id: backend, transport: "acp", command: process.execPath,
    account: { env: {}, dirs: [".fixture"], owns: [".fixture"], tokenEnv: "FIXTURE_TOKEN" } });
  app.config.agents.profiles = [profile];
  const probe = vi.spyOn(await import("../../../../src/loops/improve/probe.ts"), "probeAccount").mockResolvedValue(undefined);
  undo.push(() => probe.mockRestore());
  await saveToken(app, "bob", backend, "fixture-token");
  let state: "ok" | "expired" | "missing" = "ok";
  await add({ provides: { backends: [backend] }, provide: undefined, async check() { return { state }; } });
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  for (const id of ["ann", "bob"]) {
    await startCredentialLogin(app, id, kind);
    await until(async () => (await credentialHold(app, id, kind)).state === "logged-in");
  }
  await setCredentialSharing(app, "bob", kind, { scope: "all" });
  expect(await checkAccount(app, "ann", backend)).toMatchObject({ state: "logged-in", method: kind });
  expect(selectedCredential(await withAccount(app, "ann", profile))?.holder).toBe("ann");
  state = "expired";
  await checkCredential(app, "ann", kind);
  expect(await loggedIn(app, "ann", backend)).toBe(false);
  expect(selectedCredential(await withAccount(app, "ann", profile))?.holder).toBe("bob");
  await setCredentialSharing(app, "bob", kind, { scope: "self" });
  await expect(() => withAccount(app, "ann", profile)).rejects.toThrow(/登录/);
  await checkCredential(app, "bob", kind);
  expect(await loggedIn(app, "bob", backend)).toBe(true);
  expect(await accountState(app, "bob", backend)).toMatchObject({ method: "native", state: "logged-in" });
  state = "missing";
  await checkCredential(app, "ann", kind);
  expect(await checkAccount(app, "ann", backend)).toMatchObject({ method: kind, state: "none" });
  await checkCredential(app, "bob", kind);
  expect(await checkAccount(app, "bob", backend)).toMatchObject({ method: "native", state: "logged-in" });
  state = "ok";
  await checkCredential(app, "ann", kind);
  expect(await loggedIn(app, "ann", backend)).toBe(true);
  for (const id of ["ann", "bob"]) {
    const dir = join(accountHome(app, id), ".fixture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "login"), id);
    await logoutCredential(app, id, kind);
    expect(existsSync(join(dir, "login"))).toBe(id === "bob");
  }
});

posixIt("退出清理独占状态，共用的后端和嵌套命令目录由最后一份持有清理", async () => {
  await add();
  await add({ id: "other", check: async () => ({ state: "missing" }), provides: { backends: ["traex"], commands: [{ name: "other", state: [".acme/data/other"] }] },
    async provide(ctx) {
      mkdirSync(ctx.env.TRAE_HOME, { recursive: true });
      writeFileSync(join(ctx.env.TRAE_HOME, "login"), "shared");
      writeFileSync(join(ctx.home, ".acme/data/other/login"), "other");
    } });
  for (const kind of ["sample:sso", "sample:other"]) {
    await startCredentialLogin(app, "ann", kind);
    await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
  }
  const home = accountHome(app, "ann");
  await checkCredential(app, "ann", "sample:other");
  await expect(removeAccount(app, "ann", "traex")).rejects.toThrow(/sample:sso[\s\S]*sample:other/);
  await logoutCredential(app, "ann", "sample:sso", "owner");
  expect(existsSync(join(home, ".acme/data/login.json"))).toBe(false);
  expect(readFileSync(join(home, ".acme/data/other/login"), "utf8")).toBe("other");
  expect(readFileSync(join(home, ".trae/login"), "utf8")).toBe("shared");
  await logoutCredential(app, "ann", "sample:other");
  expect(existsSync(join(home, ".acme/data/other"))).toBe(false);
  expect(existsSync(join(home, ".trae"))).toBe(false);
});

posixIt("只改出借设置或已整份退出时，重启后的检查不会认领后端文件", async () => {
  const kind = "sample:sso", backend = "echo";
  const profile = agentProfileSchema.parse({ id: backend, transport: "acp", command: "fixture-backend", account: { owns: [".echo"] } });
  app.config.agents.profiles = [profile];
  const check = vi.fn<NonNullable<CredentialDef["check"]>>(async () => ({ state: "ok" }));
  await add({ provides: { backends: [backend] }, login: async () => ({ user: "demo" }), provide: undefined, check });
  await startCredentialLogin(app, "ann", kind);
  await logoutCredential(app, "ann", kind);
  await setCredentialSharing(app, "bob", kind, { scope: "all" });

  await reopen();
  app.config.agents.profiles = [profile];
  await tickCredentialChecks(app);
  for (const id of ["ann", "bob"]) {
    expect(await checkCredential(app, id, kind)).toMatchObject({ state: "none", suppliedBackends: [] });
    expect(await loggedIn(app, id, backend)).toBe(false);
    await removeAccount(app, id, backend);
  }
  expect(check.mock.calls.map(([ctx]) => ctx.userId)).toEqual(["owner"]);
});

posixIt.each(["停用", "撤销信任"])("插件%s后成员和本人代办均可按持久声明清理，不再执行插件代码", async mode => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const dir = join(app.home, "plugins", "credprobe"), kind = "credprobe:sso";
  mkdirSync(dir, { recursive: true });
  const backend = "credprobe:echo", sharedKind = "credprobe:shared";
  writeFileSync(join(dir, "plugin.yaml"), JSON.stringify({ id: "credprobe", name: "示例插件", permissions: { credential: true },
    backends: [{ id: "echo", name: "示例", command: "fixture-backend", account: { owns: [".demo"] } },
      { id: "nested", name: "共享", command: "fixture-nested", account: { owns: [".demo/shared"] } }] }));
  writeFileSync(join(dir, "server.mjs"), `import {mkdirSync, writeFileSync} from 'node:fs'; import {join} from 'node:path';
    export default api => { api.credential({ id: 'shared', name: '共享授权', provides: {backends:['credprobe:nested']},
      async login() { return {user:'demo'} }, async provide(ctx) { mkdirSync(join(ctx.home,'.demo/shared'),{recursive:true}); writeFileSync(join(ctx.home,'.demo/shared/login'),'shared') } });
    api.credential({ id: 'sso', name: '离线授权', provides: {backends:['credprobe:echo']},
      async login(ctx, show) { await ctx.secret.set('offline-test');
        if (ctx.userId === 'bob') { writeFileSync(join(ctx.home,'.demo','login'), 'demo'); show({url:'https://auth.example.test/pending'}); return new Promise(() => {}) }
        return {user:'demo', expiresAt:Date.now()+3600000} },
      async provide(ctx) { writeFileSync(join(ctx.home,'.demo','login'), 'demo') }, async logout() { throw Error('不应调用') } }); };`);
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await trustPlugin(app, "credprobe", "inprocess");
  for (const user of ["ann", "bob"]) {
    await startCredentialLogin(app, user, sharedKind);
    await startCredentialLogin(app, user, kind);
  }
  if (mode === "停用") await setPluginEnabled(app, "credprobe", false);
  else await untrustPlugin(app, "credprobe");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    for (const user of ["ann", "bob"]) {
      const self = user === "ann", headers = self ? { authorization: "Bearer " + await createApiToken(app, user) } : undefined;
      if (!self) forgetPlugin("credprobe");
      const url = self ? "/api/me/agent-accounts/" + backend : `/api/agent-accounts/${user}/${backend}`;
      const target = self ? `/api/credentials/${kind}` : `/api/credentials/${user}/${kind}`;
      const refused = await server.inject({ method: "DELETE", url, headers });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain("DELETE " + target);
      const path = join(accountHome(app, user), ".demo/login");
      expect(readFileSync(path, "utf8")).toBe("demo");
      expect((await server.inject({ method: "DELETE", url: target, headers })).statusCode).toBe(200);
      expect(existsSync(path)).toBe(false);
      const sharedFile = join(accountHome(app, user), ".demo/shared/login");
      expect(readFileSync(sharedFile, "utf8")).toBe("shared");
      expect((await server.inject({ method: "DELETE", url: target.replace(kind, sharedKind), headers })).statusCode).toBe(200);
      expect(existsSync(sharedFile)).toBe(false);
      expect(await listConnections(app, user)).toHaveLength(0);
      expect(await credentialHold(app, user, kind)).toMatchObject({ state: "none", refreshAt: undefined });
      expect((await server.inject({ method: "DELETE", url, headers })).statusCode).toBe(404);
    }
  } finally { await server.close(); }
});

posixIt("同种凭据从 A 改供 B，旧文件仍按持有退出，新后端要等供给成功", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const kind = "sample:sso", home = accountHome(app, "ann");
  const [a, b] = ["echo-a", "echo-b"].map(id => agentProfileSchema.parse({
    id, transport: "acp", command: "fixture-backend", account: { owns: ["." + id] },
  }));
  app.config.agents.profiles = [a, b];
  await add({ id: "shared", provides: { commands: [{ name: "shared", state: [".echo-a/shared"] }] },
    login: async () => ({ user: "demo" }),
    provide: async ctx => { writeFileSync(join(ctx.home, ".echo-a/shared/login"), "shared"); } });
  await startCredentialLogin(app, "ann", "sample:shared");
  const def = await add({ provides: { backends: [a.id], commands: [{ name: "old-cli" }] },
    login: async () => ({ user: "demo" }),
    provide: async ctx => { writeFileSync(join(ctx.home, ".echo-a/login"), "demo"); } });
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  await startCredentialLogin(app, "ann", kind);
  await setCredentialSharing(app, "ann", kind, { scope: "all" });
  undo.pop()!();
  const provide = vi.fn<NonNullable<CredentialDef["provide"]>>(async ctx => {
    mkdirSync(join(ctx.home, ".echo-b"), { recursive: true });
    writeFileSync(join(ctx.home, ".echo-b/login"), "new");
  });
  await add({ ...def, provides: { backends: [b.id], commands: [{ name: "new-cli" }] },
    check: async () => ({ state: "ok" }), refresh: async () => ({}), provide });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "ann") };
    for (const [url, caller, target] of [
      ["/api/me/agent-accounts/", headers, "/api/credentials/"],
      ["/api/agent-accounts/ann/", undefined, "/api/credentials/ann/"],
    ] as const) {
      const refused = await server.inject({ method: "DELETE", url: url + a.id, headers: caller });
      expect(refused.statusCode).toBe(409);
      for (const text of [a.id, "old-cli", "DELETE " + target + kind]) expect(refused.json().error).toContain(text);
    }
    for (const id of [a.id, b.id]) expect(await checkAccount(app, "ann", id)).toMatchObject({ state: "none", method: kind });
    expect((await accountState(app, "ann", a.id)).state).toBe("none");
    expect(await loggedIn(app, "ann", b.id)).toBe(false);
    for (const who of ["ann", "bob"]) await expect(() => withAccount(app, who, b)).rejects.toThrow(/登录/);

    provide.mockRejectedValueOnce(Error("fixture"));
    await refreshCredential(app, "ann", kind);
    await checkCredential(app, "ann", kind);
    expect(await loggedIn(app, "ann", b.id)).toBe(false);
    await expect(removeAccount(app, "ann", b.id)).rejects.toThrow(/new-cli/);
    await refreshCredential(app, "ann", kind);
    expect(await credentialHold(app, "ann", kind)).toMatchObject({
      provision: { backends: [a.id, b.id], commands: ["old-cli", "new-cli"], paths: [".echo-a", ".echo-b"] },
      suppliedBackends: [b.id],
    });
    expect(readFileSync(join(home, ".echo-b/login"), "utf8")).toBe("new");
    for (const who of ["ann", "bob"]) expect(selectedCredential(await withAccount(app, who, b))?.holder).toBe("ann");
    await expect(removeAccount(app, "ann", a.id)).rejects.toThrow(/old-cli/);
    await logoutCredential(app, "ann", kind);
    expect(existsSync(join(home, ".echo-a/login"))).toBe(false);
    expect(existsSync(join(home, ".echo-b/login"))).toBe(false);
    expect(readFileSync(join(home, ".echo-a/shared/login"), "utf8")).toBe("shared");
  } finally { await server.close(); }
});

posixIt.each([".example", ".example/backend", ".example/backend/login"])("沙箱关闭时仍可注册并供给重合的凭据目录 %s", async path => {
  const profile = agentProfileSchema.parse({ id: "demo", transport: "acp", command: "fixture", account: { owns: [".example/backend"] } });
  app.config.agents.profiles = [profile];
  app.config.agents.ownSandbox.mode = "off";
  await add({ provides: { backends: ["demo"], commands: [{ name: "example-cli", state: [path] }] },
    async provide(ctx) { writeFileSync(join(ctx.home, path, "session"), "demo"); },
  });
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(() => loggedIn(app, "ann", "demo"));
  expect(readFileSync(join(accountHome(app, "ann"), path, "session"), "utf8")).toBe("demo");
  await setCredentialSharing(app, "owner", "sample:sso", { scope: "self" });
  await setCredentialSharing(app, "ann", "sample:sso", { scope: "all" });
  for (const user of ["ann", "bob"]) {
    const selected = await withAccount(app, user, { ...profile, command: process.execPath });
    expect(selectedCredential(selected)?.holder).toBe("ann");
    await expect(openAcp(selected, { cwd: app.home })).rejects.toThrow(/后端 demo.*与命令 example-cli.*分开目录/);
  }
});

it("登录排队时按该次请求拦截退出，即使插件再次重新登记", async () => {
  const kind = "sample:sso";
  const def = await add({ provides: { backends: ["echo-a"] }, provide: undefined, login: async () => ({ user: "demo" }) });
  await startCredentialLogin(app, "ann", kind);
  undo.pop()!();
  await add({ ...def, provides: { backends: ["echo-b"] } });
  // 卡在登记完这次登录、还没轮到执行插件的地方，等两次退出都查完再放行。
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const revoking = vi.spyOn(grants, "forgetBrowserLogin").mockImplementationOnce(() => gate);
  const queued = startCredentialLogin(app, "ann", kind);
  try {
    await until(() => revoking.mock.calls.length > 0);
    undo.pop()!();
    await add({ ...def, provides: { backends: ["echo-c"] } });
    await Promise.all(["echo-a", "echo-b"].map(backend =>
      expect(removeAccount(app, "ann", backend)).rejects.toMatchObject({ status: 409 })));
  } finally {
    revoking.mockRestore();
    release();
    await expect(queued).rejects.toThrow(/取消/);
  }
});

posixIt("续签使用新的后端目录后，退出只清理两次实际供给的路径", async () => {
  const kind = "sample:sso", home = accountHome(app, "ann");
  const configure = (path: string) => {
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "echo", transport: "acp", command: "fixture-backend",
      account: { env: { ECHO_HOME: "{home}/" + path }, owns: [path] } })];
  };
  await add({ provides: { backends: ["echo"] }, login: async () => ({ user: "demo" }), refresh: async () => ({}),
    async provide(ctx) {
      mkdirSync(ctx.env.ECHO_HOME, { recursive: true });
      writeFileSync(join(ctx.env.ECHO_HOME, "login"), "demo");
    } });
  configure(".first");
  await startCredentialLogin(app, "ann", kind);
  configure(".second");
  await refreshCredential(app, "ann", kind);
  configure(".unused");
  mkdirSync(join(home, ".unused"));
  writeFileSync(join(home, ".unused/login"), "independent");
  for (const dir of [".first", ".second"]) expect(readFileSync(join(home, dir, "login"), "utf8")).toBe("demo");
  await logoutCredential(app, "ann", kind);
  for (const dir of [".first", ".second"]) expect(existsSync(join(home, dir))).toBe(false);
  expect(readFileSync(join(home, ".unused/login"), "utf8")).toBe("independent");
});

it.skipIf(process.platform === "win32")("退出时重新校验账号目录，拒绝经符号链接清理", async () => {
  await add();
  await startCredentialLogin(app, "ann", "sample:sso");
  await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
  const dir = join(accountHome(app, "ann"), ".acme");
  rmSync(dir, { recursive: true });
  const outside = join(app.home, "outside");
  mkdirSync(join(outside, "data"), { recursive: true });
  symlinkSync(outside, dir, "dir");
  await expect(logoutCredential(app, "ann", "sample:sso")).rejects.toThrow(/符号链接/);
  expect(existsSync(join(outside, "data"))).toBe(true);
  expect((await credentialHold(app, "ann", "sample:sso")).state).toBe("logged-in");
});
posixIt("提前半小时续签，过了短令牌期限仍重试，恢复不通知，确认失效才通知", async () => {
  const kind = "sample:sso";
  const hold = () => credentialHold(app, "ann", kind);
  const notices = () => all(app.db, "select title from notifications where user_id='ann'");
  const provide = vi.fn(async () => {});
  const refresh = vi.fn<NonNullable<CredentialDef["refresh"]>>(async () => ({ expiresAt: Date.now() + 2 * 3600_000 }));
  const check = vi.fn(async () => ({ state: "expired" as const }));
  await add({ provide, refresh, check, login: async () => ({ user: "demo", expiresAt: Date.now() + 2 * 3600_000 }) });
  await startCredentialLogin(app, "ann", kind);
  await until(async () => (await hold()).state === "logged-in");
  const { expiresAt, refreshAt } = await hold();
  expect(expiresAt! - refreshAt!).toBe(30 * 60_000);
  expect(await notices()).toHaveLength(0);
  expect((await myCredentials(app, "ann")).credentials[0]).toMatchObject({ state: "ok", expiresAt: undefined });
  vi.useFakeTimers();
  vi.setSystemTime(refreshAt!);
  refresh.mockRejectedValueOnce(new Error("secret=not-for-logs"));
  expect(await tickCredentialRefreshes(app)).toBe(1);
  expect(await hold()).toMatchObject({ state: "logged-in", expiresAt, refreshAt: Date.now() + 120_000, error: "正在重试续签：刷新访问令牌失败" });
  expect(JSON.stringify(await hold())).not.toContain("not-for-logs");
  expect(await tickCredentialRefreshes(app)).toBe(0);
  vi.setSystemTime(expiresAt! + 1000);
  provide.mockRejectedValueOnce(new Error("写入暂不可用"));
  expect(await tickCredentialRefreshes(app)).toBe(1);
  expect(await hold()).toMatchObject({ state: "logged-in", refreshAt: Date.now() + 300_000, error: "正在重试续签：向工具供给新令牌失败" });
  expect(await loggedIn(app, "ann", "traex")).toBe(false);
  await checkCredential(app, "ann", kind);
  expect(check).not.toHaveBeenCalled();
  expect(await notices()).toHaveLength(0);
  vi.setSystemTime((await hold()).refreshAt!);
  expect(await tickCredentialRefreshes(app)).toBe(1);
  expect(await loggedIn(app, "ann", "traex")).toBe(true);
  expect((await hold()).error).toBeUndefined();
  const failures = await all<{ detail: string }>(app.db, "select detail from audit_events where action='credentials.refresh.retry' and actor='ann' order by id");
  expect(failures.map(row => JSON.parse(row.detail))).toEqual([
    { phase: "刷新访问令牌", reason: "失败" }, { phase: "向工具供给新令牌", reason: "失败" },
  ]);
  expect(await notices()).toHaveLength(0);
  refresh.mockResolvedValueOnce(null);
  vi.setSystemTime((await hold()).refreshAt!);
  expect(await tickCredentialRefreshes(app)).toBe(1);
  expect(await hold()).toMatchObject({ state: "expired", refreshAt: undefined, error: "续签凭据已失效，需要重新授权" });
  vi.setSystemTime(Date.now() + 86400_000);
  await checkCredential(app, "ann", kind);
  expect(await notices()).toEqual([expect.objectContaining({ title: "示例授权 登录过期了" })]);
});
posixIt("成员两周没用过、或本人的登录能替他查的，每日检查不提醒过期；用过而本人的登录又借不了时提醒", async () => {
  const kind = "sample:sso";
  let state: "ok" | "expired" = "ok";
  await add({ async check() { return { state }; } });
  await startCredentialLogin(app, "ann", kind);
  await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
  const notices = () => all<{ title: string }>(app.db, "select title from notifications where user_id='ann' and title like '%过期%'");
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 15 * 86400_000);
  state = "expired";
  await checkCredential(app, "ann", kind);
  expect((await credentialHold(app, "ann", kind)).state).toBe("expired");
  expect(await notices()).toHaveLength(0);
  // 一次运行用过它（credential-outcome.ts 记 last_used_at），之后的检查照常提醒。
  await run(app.db, "update credential_holds set last_used_at=? where user_id='ann' and kind=?", new Date().toISOString(), kind);
  app.config.credentials.ownerFallback = true;
  vi.setSystemTime(Date.now() + 86400_000);
  await checkCredential(app, "ann", kind);
  expect(await notices()).toHaveLength(0);
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  await checkCredential(app, "ann", kind);
  expect(await notices()).toEqual([{ title: "示例授权 登录过期了" }]);
});
posixIt("命令拒绝短令牌时立即排续签，旧令牌不再出借，也不催重新授权", async () => {
  const kind = "sample:sso", refresh = vi.fn(async () => ({ expiresAt: Date.now() + 3600_000 }));
  await add({ refresh });
  await startCredentialLogin(app, "ann", kind);
  await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 1000);
  await expireCommandCredential(app, "ann", requireCredential(kind));
  expect(await credentialHold(app, "ann", kind)).toMatchObject({ state: "logged-in", refreshAt: Date.now() });
  expect(await loggedIn(app, "ann", "traex")).toBe(false);
  expect(await tickCredentialRefreshes(app)).toBe(1);
  expect(await loggedIn(app, "ann", "traex")).toBe(true);
  expect(await all(app.db, "select title from notifications where user_id='ann' and (title like '%到期%' or title like '%过期%')")).toHaveLength(0);
});
it("本人只检查本机 HOME；每日检查在重启后仍去重", async () => {
  const check = vi.fn(async () => ({ state: "ok" as const, user: "machine", expiresAt: Date.now() + 2 * 86400_000 }));
  const def = await add({ check });
  expect((await credentialHold(app, "owner", "sample:sso")).sharing.scope).toBe("all");
  await tickCredentialChecks(app); await tickCredentialChecks(app);
  expect(check).toHaveBeenCalledOnce();
  expect(check.mock.calls[0]).toBeDefined();
  expect((await myCredentials(app, "owner")).credentials[0]).toMatchObject({ machine: true, login: false, state: "expiring", reason: "用的是这台机器上已有的登录" });
  await expect(() => startCredentialLogin(app, "owner", "sample:sso")).rejects.toThrow();
  expect(await all(app.db, "select * from notifications where title like '%三天内到期%'")).toHaveLength(1);
  expect(def.check).toBe(check);
});
posixIt("登录中重复请求共享链接；取消阻止晚回调供给和秘密写入", async () => {
  let finish!: () => void, ctx!: Parameters<CredentialDef["login"]>[0];
  const provide = vi.fn(async () => {});
  await add({ provide, async login(c, show) { ctx = c; show({ url: "https://auth.example.test/device" }); await new Promise<void>(r => finish = r); return { user: "ann" }; } });
  await startCredentialLogin(app, "ann", "sample:sso");
  expect((await myCredentials(app, "ann")).credentials[0].state).toBe("logging-in");
  await expect(removeAccount(app, "ann", "traex")).rejects.toThrow(/sample:sso/);
  expect(await startCredentialLogin(app, "ann", "sample:sso")).toEqual({ url: "https://auth.example.test/device" });
  await logoutCredential(app, "ann", "sample:sso"); finish(); await new Promise(r => setImmediate(r));
  expect(provide).not.toHaveBeenCalled();
  await expect(ctx.secret.set("late-secret")).rejects.toThrow();
  expect((await credentialHold(app, "ann", "sample:sso")).state).toBe("none");
});
posixIt("总览和个人清单各查询一次持有，登录中的链接与验证码只给本人", async () => {
  const kind = "sample:sso";
  await add();
  await add({ id: "pending", async login(_ctx, show) {
    show({ url: "https://auth.example.test/pending", code: "DEMO" });
    return new Promise(() => {});
  } });
  for (const id of ["ann", "bob"]) {
    await startCredentialLogin(app, id, kind);
    await until(async () => (await credentialHold(app, id, kind)).state === "logged-in");
  }
  await setCredentialSharing(app, "ann", "sample:pending", { scope: "self" });
  await startCredentialLogin(app, "ann", "sample:pending");
  rmSync(accountHome(app, "bob"), { recursive: true });
  await run(app.db, "update credential_holds set expires_at=1 where user_id='ann' and kind=?", kind);
  const many = vi.spyOn(queries, "all"), single = vi.spyOn(queries, "one");
  try {
    const own = await myCredentials(app, "ann");
    expect(own.credentials.map(c => c.state)).toEqual(["expired", "logging-in"]);
    expect(own.credentials[1]).toMatchObject({ url: "https://auth.example.test/pending", code: "DEMO" });
    expect([...many.mock.calls, ...single.mock.calls]).toHaveLength(3); // Caller profile, all holds, eligible candidates.
    many.mockClear(); single.mockClear();
    const { people } = await allCredentials(app);
    expect([...many.mock.calls, ...single.mock.calls]).toHaveLength(1);
    expect(people.map(p => p.credentials.map(c => c.state))).toEqual([["logging-in", "expired"], ["none"], ["unknown", "unknown"]]);
    for (const c of people.flatMap(p => p.credentials)) {
      expect(c).not.toHaveProperty("url");
      expect(c).not.toHaveProperty("code");
    }
  } finally {
    many.mockRestore(); single.mockRestore();
    await logoutCredential(app, "ann", "sample:pending");
  }
});

posixIt("续签不响应取消也在两分钟内结束，不堵住退出", async () => {
  let begin!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  await add({ provide: async () => {}, refresh: () => { begin(); return new Promise(() => {}); } });
  await startCredentialLogin(app, "ann", "sample:sso"); await until(async () => (await credentialHold(app, "ann", "sample:sso")).state === "logged-in");
  vi.useFakeTimers(); const job = refreshCredential(app, "ann", "sample:sso");
  await started;
  await vi.advanceTimersByTimeAsync(120_001); await job;
  expect(await credentialHold(app, "ann", "sample:sso")).toMatchObject({ state: "logged-in", error: "正在重试续签：刷新访问令牌超时" });
  await logoutCredential(app, "ann", "sample:sso");
});
it.skipIf(process.platform === "win32")("安装目录只读、状态预建；本人默认清单显示 state；拒绝逃逸和符号链接", async () => {
  const install = mkdtempSync(join(tmpdir(), "credential-install-"));
  undo.push(() => rmSync(install, { recursive: true, force: true }));
  await add({ provides: { backends: ["traex"], commands: [{ name: "acme", install: [install, "~/.fixture-install-missing"], state: [".fixture-state"] }] } });
  const home = await ensureAccountHome(app, "ann");
  expect(existsSync(join(home, ".fixture-state"))).toBe(true);
  expect(credentialInstallDirs(app)).toEqual([canonical(install)]);
  expect((await myCredentials(app, "ann")).credentials[0].missingInstall).toEqual(["~/.fixture-install-missing"]);
  expect((await sandboxStatus(app)).defaults.hidden).toContain(canonical(join(homedir(), ".fixture-state")));
  await expect(() => registerCredential("bad", { id: "sso", name: "坏路径", login: async () => ({ user: "a" }), provides: { commands: [{ name: "x", state: ["../secrets"] }] } }, () => ({}), app)).rejects.toThrow();
  const rel = ".fixture-link"; symlinkSync(app.home, join(home, rel), "dir");
  undo.push(await registerCredential("second", { id: "sso", name: "连接", login: async () => ({ user: "a" }), provides: { commands: [{ name: "x", state: [rel] }] } }, () => ({}), app));
  await expect(() => ensureAccountHome(app, "ann")).rejects.toThrow(/符号链接/);
  await expect(() => registerCredential("third", { id: "sso", name: "安装", login: async () => ({ user: "a" }), provides: { commands: [{ name: "x", install: [app.home] }] } }, () => ({}), app)).rejects.toThrow();
});
