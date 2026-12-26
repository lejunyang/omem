import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema, loadConfig } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { accountEntry, ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { ROUTE_RULES } from "../../../../src/kernel/identity/routes.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("../../../../src/kernel/agent/accounts/quota.ts", async load => ({
  ...await load<typeof import("../../../../src/kernel/agent/accounts/quota.ts")>(),
  quotaProfiles: vi.fn(async () => []),
}));

describe("成员 AI 顺序设置与工具提示", () => {
  let app: App;
  let server: Awaited<ReturnType<typeof startServer>>;
  let memberHeaders: { authorization: string };
  beforeEach(async () => {
    app = await testApp();
    app.config.agents.profiles = [agentProfileSchema.parse({
      id: "demo", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
      transport: "acp", account: { owns: [".demo"], tokenEnv: "DEMO_TOKEN" },
    })];
    app.config.agents.default = "demo";
    await createUser(app, { id: "member", name: "示例成员" });
    memberHeaders = { authorization: "Bearer " + await createApiToken(app, "member") };
    server = await startServer(app, { port: 0, quiet: true });
    setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
  });
  afterEach(async () => {
    setSandboxSupportForTests(undefined);
    await server.close();
    app.db.close();
    closeVault(app.home);
    rmSync(app.home, { recursive: true, force: true });
  });
  const members = { login: "meanwhile", order: [
    { profile: "demo", use: "own", model: "standard", effort: "low", note: "先用成员账号" },
    { profile: "demo", use: "owner", model: "economy" },
  ] };

  it("本人可完整保存顺序，整页设置和专用接口返回同一配置", async () => {
    const url = "/api/agent-accounts/members";
    expect((await server.inject({ url })).json()).toEqual({ order: [], login: "meanwhile", backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 } });
    expect(ROUTE_RULES["GET " + url]).toBe("owner");
    expect(ROUTE_RULES["PUT " + url]).toBe("owner");
    expect((await server.inject({ url, method: "PUT", payload: members })).json()).toMatchObject(members);
    expect(loadConfig(app.home).agents.members).toMatchObject(members);
    expect((await server.inject({ url: "/api/settings?section=members" })).json().config.agents.members).toMatchObject(members);
    const next = { login: "wait", order: [{ profile: "demo", use: "own" }] };
    expect((await server.inject({ url: "/api/settings", method: "PUT", payload: { agents: { members: next } } })).statusCode).toBe(200);
    expect((await server.inject({ url })).json()).toMatchObject(next);
    app.config.agents.members.spaceWork = { own: true, ownerBelow: 40 };
    expect((await server.inject({ url, method: "PUT", payload: { order: [], login: "meanwhile" } })).statusCode).toBe(200);
    expect(app.config.agents.members.order).toEqual([]);
    // The order editor sends no spaceWork: what the owner set for members' spaces stays.
    expect(app.config.agents.members.spaceWork).toEqual({ own: true, ownerBelow: 40 });
  });

  it("本人可关闭后台任务优先用共享后端，单改成员 AI 顺序时保留开关", async () => {
    const url = "/api/agent-accounts/members";
    const off = { ...members, backgroundShared: false };
    expect((await server.inject({ url, method: "PUT", payload: off })).json()).toMatchObject(off);
    expect((await server.inject({ url: "/api/settings?section=members" })).json().config.agents.members).toMatchObject(off);
    await server.inject({ url, method: "PUT", payload: { order: [], login: "wait" } });
    expect(loadConfig(app.home).agents.members).toMatchObject({ order: [], login: "wait", backgroundShared: false });
    const on = { ...members, backgroundShared: true };
    expect((await server.inject({ url: "/api/settings", method: "PUT", payload: { agents: { members: on } } })).statusCode).toBe(200);
    expect((await server.inject({ url })).json()).toMatchObject(on);
  });

  it("成员即使获授设置编辑能力，也不能改成员 AI 顺序", async () => {
    for (const capability of ["settings.members.view", "settings.members.edit", "settings.ai.edit"]) {
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('member',?,'global','','allow','0','owner','0')", capability);
    }
    for (const method of ["GET", "PUT"] as const) {
      expect((await server.inject({ url: "/api/agent-accounts/members", method, headers: memberHeaders, ...(method === "PUT" ? { payload: members } : {}) })).statusCode).toBe(403);
    }
    expect((await server.inject({ url: "/api/settings", method: "PUT", headers: memberHeaders, payload: { agents: { members } } })).statusCode).toBe(403);
    expect((await server.inject({ url: "/api/settings?section=members", headers: memberHeaders })).json().config).not.toHaveProperty("agents.members");
    expect((await server.inject({ url: "/api/settings", method: "PUT", headers: memberHeaders, payload: { agents: { members: { backgroundShared: false } } } })).statusCode).toBe(403);
    expect(app.config.agents.members).toEqual({ order: [], login: "meanwhile", backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 } });
  });

  it("无效的用途、登录策略和额外字段均拒绝且不改原配置", async () => {
    for (const payload of [
      { order: [{ profile: "demo", use: "other" }] },
      { login: "later" },
      { backgroundShared: "false" },
      { order: [{ profile: "", use: "own" }] },
      { order: [], extra: true },
    ]) {
      expect((await server.inject({ url: "/api/agent-accounts/members", method: "PUT", payload })).statusCode).toBe(400);
    }
    expect(app.config.agents.members).toEqual({ order: [], login: "meanwhile", backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 } });
  });

  it("list_ai_backends 仅向成员展示自己的登录状态和配置的借用方式", async () => {
    app.config.agents.members = { backgroundShared: true, spaceWork: { own: true, ownerBelow: 70 }, login: "meanwhile", order: [
      { profile: "demo", use: "own" }, { profile: "demo", use: "owner", model: "economy" },
    ] };
    const list = async (userId: string) => {
      const r = await callTool({ app, userId, actor: "agent", tools: new Set(["list_ai_backends"]),
        runId: null, spaceId: "personal-member", spaces: ["personal-member"] }, "list_ai_backends", {});
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text).backends.find((p: { id: string }) => p.id === "demo");
    };
    const missing = await list("member");
    expect(missing.memberAccount).toMatchObject({ loggedIn: false, status: "没登录（会先用别的）",
      order: [{ use: "own", status: "没登录（会先用别的）" }, { use: "owner", status: "借本人的（额度充足时）", model: "economy" }] });
    await ensureAccountHome(app, "member", accountEntry(app, "demo")!);
    await run(app.db, "insert into kv(key,value) values('agent_account:member:demo',?)", JSON.stringify({ state: "logged-in", user: "member@example.test" }));
    expect((await list("member")).memberAccount).toMatchObject({ loggedIn: true, status: "你自己登录了" });
    expect((await list("owner")).memberAccount).toBeUndefined();
    app.config.agents.members.login = "wait";
    await run(app.db, "delete from kv where key='agent_account:member:demo'");
    expect((await list("member")).memberAccount.status).toBe("没登录（等待授权）");
  });
});
