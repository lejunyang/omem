import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { DeviceContext, DeviceProvider } from "../../../../packages/plugin-sdk/server.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { setToolResolverForTests } from "../../../../src/core/tools.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { logoutCredential, registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { createSession } from "../../../../src/kernel/identity/login/sessions.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { testApp } from "../../../helpers.ts";

describe("设备来源按成员授权和登录", async () => {
  const app = await testApp(), undo: (() => void)[] = [];
  const source = "lab:pool", kind = "lab:account", log = join(app.home, "member-aactl.jsonl");
  const owner = "test-owner", member = "sam", other = "lee";
  let server: Awaited<ReturnType<typeof startServer>>;
  const tokens: Record<string, string> = { owner };
  const actions: string[] = [];
  const record = (op: string, ctx: DeviceContext) => {
    actions.push(op + "/" + ctx.userId);
    expect(ctx.login?.userId).toBe(ctx.userId);
    expect(ctx.login?.home).toBe(accountHome(app, ctx.userId));
    expect(ctx.login?.env.HOME).toBe(ctx.login?.home);
    expect(ctx.spaceId).toBe(personalSpaceId(ctx.userId));
  };
  const provider: DeviceProvider = {
    id: "pool", label: "测试设备池", access: "members", memberCredential: "account",
    async list(ctx) { record("list", ctx); return [{ key: "phone", label: "示例手机" }]; },
    async acquire(ctx, req) {
      record("acquire", ctx);
      return { key: req.key ?? "phone", label: "示例手机", adb: "handset.example.test:5555",
        expiresAt: new Date(Date.now() + 45_000).toISOString() };
    },
    async renew(ctx) { record("renew", ctx); return { expiresAt: new Date(Date.now() + 900_000).toISOString() }; },
    async release(ctx) { record("release", ctx); },
  };
  const request = (user: string, url: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", payload?: object) =>
    server.inject({ method, url: "/api/" + url, headers: { authorization: "Bearer " + tokens[user] }, payload });
  const permit = async (id: string, caps: string[], preset = "member") => {
    const res = await request("owner", "members/" + id + "/capabilities", "PUT", {
      preset, overrides: caps.map(capability => ({ capability, scope_kind: "global", scope_id: "", effect: "allow" })),
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const list = (id: string) => request(id, "remote/devices");
  const open = (id: string, args: object = { provider: source }) => request(id, "remote/sessions", "POST", { kind: "device", ...args });
  async function login(id: string) {
    mkdirSync(accountHome(app, id), { recursive: true });
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?) on conflict(user_id,kind) do update set state='logged-in'",
      id, kind, JSON.stringify({ scope: "all", members: [] }));
  }
  beforeAll(async () => {
    app.config.token = owner;
    for (const id of [member, other]) {
      await createUser(app, { id, name: "成员 " + id });
      await createSession(app, id, { via: "link" });
      tokens[id] = await createApiToken(app, id);
    }
    process.env.FAKE_AACTL_LOG = log;
    setToolResolverForTests(name => name === "aactl" ? [process.execPath, join(import.meta.dirname, "fake-aactl.ts")] : null);
    const api = registerProcessHooks(manifestSchema.parse({ id: "lab", name: "实验室", permissions: { deviceProvider: true, credential: true } }), undo);
    undo.push(await registerCredential("lab", { id: "account", name: "实验室账号", provides: {}, async login(ctx) { return { user: ctx.userId }; } }, undefined, app));
    api.deviceProvider(provider);
    api.deviceProvider({ ...provider, id: "private", access: undefined, memberCredential: undefined });
    expect(() => api.deviceProvider({ ...provider, id: "wrong", memberCredential: "other:account" })).toThrow(/凭据/);
    const locked = registerProcessHooks(manifestSchema.parse({ id: "locked", name: "其他来源", permissions: { deviceProvider: true } }), undo);
    expect(() => locked.deviceProvider(provider)).toThrow(/credential/);
    server = await startServer(app, { port: 0, quiet: true });
  });
  beforeEach(async () => {
    actions.length = 0;
    await permit(member, []);
    await permit(other, []);
    await logoutCredential(app, member, kind);
    await login(other);
  });
  afterAll(async () => {
    await server?.close();
    for (const fn of undo.reverse()) fn();
    delete process.env.FAKE_AACTL_LOG;
    setToolResolverForTests(null);
    app.db.close();
  });

  it("独立授权，不回退到其他人共享的登录，不调用仅限本人的旧来源", async () => {
    expect((await list(member)).statusCode).toBe(403);
    expect((await open(other)).statusCode).toBe(403);
    for (const role of ["viewer", "observer"]) {
      await permit(member, ["remote.devices"], role);
      expect((await list(member)).statusCode).toBe(403);
    }
    await permit(member, ["remote.devices"]);
    expect((await request(member, "remote")).json()).toMatchObject({
      desktop: false, mayBrowse: false, profiles: [], emulator: false, device: { available: true, providers: true },
    });
    expect((await list(member)).json()).toEqual({ devices: [], providers: [{
      id: source, label: provider.label, offers: [], login: { kind, name: "实验室账号" },
    }] });
    expect((await open(member)).statusCode).toBe(403);
    expect((await open(member, { provider: "lab:private" })).statusCode).toBe(404);
    expect((await open(member, { serial: "demo-usb" })).statusCode).toBe(403);
    expect((await request(member, "remote/devices/connect", "POST", { address: "example.test:5555" })).statusCode).toBe(403);
    expect((await request(member, "remote/sessions", "POST", { kind: "desktop" })).statusCode).toBe(403);
    expect((await request(member, "remote/sessions", "POST", { kind: "browser" })).statusCode).toBe(403);
    expect((await request(member, "emulator/status")).statusCode).toBe(403);
    expect(actions).toEqual([]);
    expect(readFileSync(log, "utf8")).not.toContain('"devices","list"');
  });

  it("成员自行选机，不能跨人查看、复用、关闭或转交，撤权断开并以原成员归还", async () => {
    await login(member);
    await permit(member, ["remote.devices"]);
    await permit(other, ["remote.devices"]);
    expect((await list(member)).json().providers[0].offers).toEqual([{ key: "phone", label: "示例手机" }]);
    const res = await open(member, { provider: source, key: "phone" });
    expect(res.statusCode, res.body).toBe(200);
    const { id, src } = res.json(), path = "remote/sessions/" + id;
    expect(res.body).not.toMatch(/handset\.example|fake-aactl-token/);
    expect((await request(member, "remote")).json().sessions).toMatchObject([{ id, mine: true, device: { provider: source } }]);
    expect((await request(other, "remote")).json().sessions).toEqual([]);
    expect((await request(other, path + "/view", "POST")).statusCode).toBe(403);
    expect((await request(other, path, "DELETE")).statusCode).not.toBe(200);
    expect((await open(other, { provider: source, key: "phone" })).statusCode).toBe(409);
    await logoutCredential(app, other, kind);
    expect((await open(other, { provider: source, key: "phone" })).statusCode).toBe(403);
    expect((await open("owner", { serial: "handset.example.test:5555" })).statusCode).toBe(409);
    expect((await request(member, path + "/grants", "POST", { userId: other, mode: "operate" })).statusCode).toBe(403);
    const cookie = res.cookies[0], headers = { cookie: cookie.name + "=" + cookie.value };
    expect(await (await fetch(app.baseUrl + src, { headers })).text()).toBe("示例设备画面");
    const ws = new WebSocket(app.baseUrl.replace(/^http/, "ws") + src.replace("/?token", "/ws?token"), { headers });
    await once(ws, "message");
    await expect.poll(() => actions).toContain("renew/sam");
    await permit(member, []);
    await expect.poll(() => ws.readyState).toBe(WebSocket.CLOSED);
    await expect.poll(() => actions).toContain("release/sam");
    expect(actions).toEqual(["list/sam", "acquire/sam", "renew/sam", "release/sam"]);
    expect((await request(member, path + "/view", "POST")).statusCode).toBe(404);
    expect((await auditLog(app)).filter(e => e.actor === member && e.action.startsWith("remote.device.")).slice(0, 3)).toMatchObject([
      { action: "remote.device.release", detail: { ok: true } },
      { action: "remote.device.renew", detail: { ok: true } },
      { action: "remote.device.acquire", detail: { key: "phone" } },
    ]);
  });

  it("未指定设备时也用个人账号，关闭会话会归还，退出后不拿新登录续用旧租约", async () => {
    await permit(other, ["remote.devices"]);
    const opened = await open(other);
    expect(opened.statusCode, opened.body).toBe(200);
    expect((await request(other, "remote/sessions/" + opened.json().id, "DELETE")).statusCode).toBe(200);
    expect(actions.slice(-2)).toEqual(["acquire/lee", "release/lee"]);
    const again = await open(other);
    await logoutCredential(app, other, kind);
    expect((await list(other)).json().providers[0].login.kind).toBe(kind);
    await login(other);
    expect((await request(other, "remote/sessions/" + again.json().id + "/view", "POST")).statusCode).toBe(404);
    await expect.poll(async () => (await auditLog(app)).find(e => e.action === "remote.device.release")?.detail).toMatchObject({ ok: false });
    expect(actions.at(-1)).toEqual("acquire/lee");
  });

  it("登录过期返回连接入口，其他错误不带凭据和插件原文", async () => {
    await permit(other, ["remote.devices"]);
    const spy = vi.spyOn(provider, "list");
    try {
      spy.mockRejectedValueOnce(Object.assign(new Error("sensitive fixture"), { code: "DEVICE_LOGIN_REQUIRED" }));
      expect((await list(other)).json().providers[0].login.kind).toBe(kind);
      spy.mockRejectedValueOnce(new Error("sensitive fixture"));
      const result = await list(other);
      expect(result.body).not.toContain("sensitive fixture");
      expect(result.json().providers[0].error).toContain("列出设备失败");
    } finally { spy.mockRestore(); }
  });

  it("设备池跟随插件空间，移出空间或收回自定义角色里的权限都立即结束会话", async () => {
    const space = await createSpace(app, { id: "lab-project", name: "项目 A" });
    const cleanup: (() => void)[] = [], released: string[] = [];
    const scoped = "project:pool";
    const hook = registerProcessHooks(manifestSchema.parse({
      id: "project", name: "项目设备", space: { id: space.id, name: space.name }, permissions: { deviceProvider: true },
    }), cleanup);
    hook.deviceProvider({
      id: "pool", label: "项目设备", access: "members",
      async list(ctx) { return [{ key: "test", label: ctx.spaceId }]; },
      async acquire(ctx) { return { key: "test", label: ctx.spaceId, adb: "demo-usb" }; },
      async release(ctx) { released.push(ctx.userId); },
    });
    try {
      const role = "device-user";
      const saved = await request("owner", "access/roles", "POST", {
        id: role, name: "设备使用者", scope: "global", permissions: ["remote.devices"],
      });
      expect(saved.statusCode, saved.body).toBe(200);
      await permit(member, [], role);
      expect((await list(member)).json().providers.map((p: { id: string }) => p.id)).toEqual([source]);
      expect((await open(member, { provider: scoped })).statusCode).toBe(404);
      const assign = async (role: string | null) => {
        const r = await request("owner", "users/" + member + "/spaces", "PUT", { space: space.id, role });
        expect(r.statusCode, r.body).toBe(200);
      };
      for (const change of ["space", "role"]) {
        await assign("reader");
        const opened = await open(member, { provider: scoped });
        expect(opened.statusCode, opened.body).toBe(200);
        expect(opened.json().title).toBe(space.id);
        if (change === "space") await assign(null);
        else expect((await request("owner", "access/roles/" + role, "PUT", { permissions: [] })).statusCode).toBe(200);
        expect((await request(member, "remote/sessions/" + opened.json().id + "/view", "POST")).statusCode).toBe(404);
        await expect.poll(() => released.length).toBe(change === "space" ? 1 : 2);
      }
      expect(released).toEqual([member, member]);
    } finally { for (const fn of cleanup.reverse()) fn(); }
  });
});
