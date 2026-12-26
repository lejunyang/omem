import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgetPlugin, loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { savePeers } from "../../../src/kernel/peers/peers.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { roleSourceText, saveRoleOverride } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { configSchema } from "../../../src/core/config.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { ownerControls, ownerSettings, settingSections } from "../../../src/kernel/identity/settings-sections.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { run, all, stmt } from "../../../src/core/db.ts";

it("maps every schema key including optional settings, and reserves identity and host controls", () => {
  expect(Object.keys(settingSections).sort()).toEqual(Object.keys(configSchema.shape).sort());
  expect(ownerSettings).toEqual(expect.arrayContaining(["mentions.reply", "lark.commands", "security", "agents.accounts",
    "agents.accountIsolation", "agents.backendFullAccess", "host", "https", "shares.expiryDays", "token", "node", "backups"]));
});

it("projects sections, rejects mixed writes atomically and audits changed keys without values", async () => {
  const app = await testApp();
  app.config.shares.expiryDays = 7;
  app.config.notify.outletAskGrants.other = { mailbox: ["approval"] };
  app.config.notify.outlets.other = [];
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await createUser(app, { id: "reader", name: "用户", role: "observer" });
    const headers = { authorization: "Bearer " + await createApiToken(app, "reader") };
    const get = (url: string) => server.inject({ url, headers });
    const put = (payload: object) => server.inject({ method: "PUT", url: "/api/settings", headers, payload });
    expect((await get("/api/me")).json().ownerName).toBe("主人");
    await run(app.db, "update users set name=? where id='owner'", "项目负责人");
    expect((await get("/api/me")).json().ownerName).toBe("项目负责人");
    expect((await get("/api/settings")).statusCode).toBe(403);
    for (const capability of ["settings.assistant.view", "settings.assistant.edit", "settings.security.view", "settings.channels.edit"]) {
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('reader',?,'global','','allow','0','owner','0')", capability);
    }
    expect((await get("/api/settings/sections")).json().sections.assistant).toEqual({ view: true, edit: true });
    for (const patch of [{ ownerOpenId: "ou_example" }, { capture: { space: "example" } }, { knowledge: { direction: "示例" } }]) {
      const denied = await put({ lark: patch });
      expect(denied.statusCode, denied.body).toBe(403);
    }
    const mixed = await put({ lark: { enabled: true }, port: app.config.port + 1 });
    expect(mixed.statusCode, mixed.body).toBe(403);
    expect((await server.inject({ url: "/api/settings?section=channels" })).json().config.lark.enabled).toBe(false);
    const view = (await get("/api/settings?section=assistant")).json();
    expect(view.config).toHaveProperty("lark.commands");
    for (const field of ["ownerOpenId", "appSecretEnv", "bots", "capture", "knowledge"]) {
      expect(view.config.lark).not.toHaveProperty(field);
    }
    expect(view.config.agents.autoAdvance).toEqual(app.config.agents.autoAdvance);
    expect(view.config.agents.accounts).toBeUndefined();
    expect(view.config.security).toBeUndefined();
    expect(view.config.token).toBeUndefined();
    expect(view.config.notify).not.toHaveProperty("outlets");
    expect(view.config.notify).not.toHaveProperty("outletAskGrants");
    const owner = (await server.inject({ url: "/api/settings?section=assistant" })).json();
    expect(owner.config.notify.outletAskGrants.other.mailbox).toEqual(["approval"]);
    expect(owner.config.notify.outlets.other).toEqual([]);
    expect(view.home).toBeUndefined();
    expect((await put({ ...view.config, port: app.config.port + 1, timezone: "UTC" })).statusCode).toBe(403);
    expect((await put({ agents: { backendFullAccess: ["example"] } })).statusCode).toBe(403);
    expect((await put({ browserBridge: { timeoutSeconds: 240 } })).statusCode).toBe(403);
    expect((await put({ remoteGrants: { defaultHours: 4, maxHours: 24 } })).statusCode).toBe(403);
    const hidden = await put({ mentions: { reply: { lark: { group: "auto" } } } });
    expect(hidden.statusCode).toBe(403);
    expect(hidden.body).toContain("mentions.reply");
    const tz = app.config.timezone === "UTC" ? "Asia/Tokyo" : "UTC";
    expect((await put({ shares: { expiryDays: app.config.shares.expiryDays } })).statusCode).toBe(200);
    const refused = await put({ timezone: tz, shares: { expiryDays: 0 } });
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain("shares.expiryDays");
    expect(app.config.timezone).not.toBe(tz);
    const saved = await put({ ...view.config, port: app.config.port, timezone: tz });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().config).not.toHaveProperty("port");
    const audit = await all(app.db, "select actor,detail from audit_events where action='settings.update'");
    expect(audit).toEqual([{ actor: "reader", detail: JSON.stringify({ changes: { assistant: ["timezone"] } }) }]);
  } finally { await server.close(); app.db.close(); }
});

it("guards the review settings form; the old tier list is gone", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await saveRole(app, { id: "delegator", name: "编码交办", scope: "global", permissions: ["code.delegate"] });
    for (const [id, role, effect] of [["review-reader", "member", "allow"], ["coder", "delegator", "deny"]]) {
      await createUser(app, { id, role, name: id });
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'settings.assistant.view','global','',?,'0','owner')", id, effect);
      const headers = { authorization: "Bearer " + await createApiToken(app, id) };
      const get = (url: string) => server.inject({ url, headers });
      const reader = effect === "allow";
      expect((await get("/api/review-settings")).statusCode).toBe(reader ? 200 : 403);
      expect((await get("/api/review-options")).statusCode).toBe(reader ? 200 : 403);
      expect((await get("/api/review-tiers")).statusCode).toBe(404);
      if (reader) {
        // A page opened before the tiers went away may still send them: they are dropped, the rest saves.
        const payload = { tiers: [{ id: "light", name: "轻", when: null, checks: ["reviewer"], maxRounds: 1 }], checks: {}, rereviewAllEvery: 4 };
        const save = () => server.inject({ method: "PUT", url: "/api/review-settings", headers, payload });
        expect((await save()).statusCode).toBe(403);
        await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'settings.assistant.edit','global','','allow','0','owner')", id);
        app.config.review.excludedModels = ["example-model"];
        expect((await save()).statusCode).toBe(200);
        expect((await get("/api/review-settings")).json()).toMatchObject({ rereviewAllEvery: 4, excludedModels: ["example-model"] });
        expect(app.config.review).not.toHaveProperty("tiers");
        await server.inject({ method: "PUT", url: "/api/review-settings", headers, payload: { ...payload, excludedModels: [] } });
        expect((await get("/api/review-settings")).json().excludedModels).toEqual([]);
        const agents = (await get("/api/settings?section=assistant")).json().agents;
        expect(agents.length).toBeGreaterThan(0);
        for (const backend of agents)
          expect(Object.keys(backend).every(k => ["id", "name", "installed", "transport", "model", "effort", "probe", "canProbe", "pluginBackend"].includes(k))).toBe(true);
      }
    }
  } finally { await server.close(); app.db.close(); }
});


it("成员读插件列表、详情和改图标都能渲染权限，服务命令和目录仅本人可见", async () => {
  const app = await testApp();
  const root = join(app.home, "plugins");
  const dir = join(root, "probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), JSON.stringify({
    id: "probe", name: "探针", tools: ["read_page"],
    services: [{ name: "echo", command: "node", args: ["private-service.mjs"] }],
  }));
  await loadPlugins(app, [{ dir: root, source: "data" }]);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await createUser(app, { id: "reader", name: "用户", role: "observer" });
    const headers = { authorization: "Bearer " + await createApiToken(app, "reader") };
    const grant = stmt(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('reader',?,'global','','allow','0','owner')");
    await grant.run("settings.ai.view");
    const url = "/api/plugins/probe";
    const owner = (await server.inject({ url })).json();
    expect(owner).toMatchObject({ dir, services: [{ command: "node private-service.mjs" }], permissions: { services: ["node private-service.mjs"] } });
    const list = await server.inject({ url: "/api/plugins", headers });
    const detail = await server.inject({ url, headers });
    expect(list.statusCode).toBe(200);
    expect(detail.statusCode).toBe(200);
    const card = detail.json();
    expect(list.json().find((p: { id: string }) => p.id === "probe")).toEqual(card);
    expect(card).toMatchObject({
      id: "probe", iconChosen: false, services: [], streams: [], spaces: [], flows: [], rules: [], hooks: [], mcp: [],
      agents: [], skills: [], tools: [], permissions: {
        tools: [], writes: false, hostTools: ["read_page"], providers: [], platforms: [], uses: [], services: [], agentLogin: [], space: null,
      },
    });
    expect(card).not.toHaveProperty("dir");
    expect(detail.body).not.toContain("private-service.mjs");
    await grant.run("settings.ai.edit");
    const edited = await server.inject({ method: "PUT", url: url + "/icon", headers, payload: { icon: "star" } });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toEqual({ ...card, icon: "star", iconChosen: true });
  } finally { forgetPlugin("probe"); await server.close(); app.db.close(); }
});

it("旧 agents.manage 成员可改档案摘要，凭据、目录、私有记忆和档案原文只对本人可见", async () => {
  const app = await testApp();
  await saveRole(app, { id: "profiles", name: "档案管理", scope: "global", permissions: ["agents.manage"] });
  await createUser(app, { id: "manager", name: "成员", role: "profiles" });
  const headers = { authorization: "Bearer " + await createApiToken(app, "manager") };
  const url = "/api/agents/example";
  const rawUrl = "/api/library-files/agent/example";
  const privateFields = {
    cwd: join(app.home, "private"), prompt: "档案的私有指令", fullAccess: true,
    mcp: { demo: { url: "https://example.org/mcp", headers: { Authorization: "fixture-secret" } } },
  };
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const summary = { name: "example", description: "示例", status: "draft", model: "example-model" };
    expect((await server.inject({ method: "PUT", url, payload: { ...summary, ...privateFields } })).statusCode).toBe(200);
    const memory = await remember(app, { spaceId: "personal", kind: "fact", content: "档案的专属记忆", createdBy: "user", agent: "example" });
    expect((await server.inject({ url: "/api/agents", headers })).json()).toContainEqual({ ...summary, canEdit: true, canDelete: true });
    expect((await server.inject({ url, headers })).json()).toEqual(summary);
    for (const field of ["cwd", "mcp", "fullAccess", "mcpServers", "prompt"]) {
      const refused = await server.inject({ method: "PUT", url, headers, payload: { description: "忽略整次修改", [field]: null } });
      expect(refused.statusCode, field).toBe(403);
    }
    const updated = await server.inject({ method: "PUT", url, headers, payload: { status: "active" } });
    expect(updated.json()).toEqual({ ...summary, status: "active" });
    expect((await server.inject({ url })).json()).toMatchObject({ ...privateFields, memories: [{ id: memory.id }] });

    const { raw } = (await server.inject({ url: rawUrl })).json();
    expect(raw).toContain("fixture-secret");
    expect((await server.inject({ url: rawUrl, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "PUT", url: rawUrl, headers, payload: { raw } })).statusCode).toBe(403);
    expect((await server.inject({ method: "PUT", url: rawUrl, payload: { raw } })).statusCode).toBe(200);
    const skillUrl = "/api/library-files/skill/example";
    const skillRaw = "---\ndescription: 示例技能\n---\n技能正文\n";
    expect((await server.inject({ method: "PUT", url: skillUrl, headers, payload: { raw: skillRaw } })).statusCode).toBe(200);
    expect((await server.inject({ url: skillUrl, headers })).json()).toEqual({ raw: skillRaw });

    const roleUrl = "/api/roles/reviewer";
    const roleText = roleSourceText("reviewer") + "\n本人给评审的私有指令\n";
    const role = saveRoleOverride(app, "reviewer", roleText);
    const roleMemory = await remember(app, { spaceId: "personal", kind: "fact", content: "评审的专属记忆", createdBy: "user", agent: "reviewer" });
    const proposal = await createProposal(app, { target: "reviewer", kind: "prompt", title: "调整评审重点", reason: "复盘建议", content: { prompt: "私有建议正文" }, runId: null });
    app.config.agents.roles.reviewer = "example";
    app.config.agents.roleModels.reviewer = { example: { model: "example-model", effort: "high" } };
    const roleRow = { name: role.name, description: role.description };
    const roleSummary = { ...roleRow, defaults: { agent: "example", byBackend: app.config.agents.roleModels.reviewer } };
    expect((await server.inject({ url: "/api/roles", headers })).json()).toContainEqual({ ...roleRow, group: "编码与评审" });
    const memberRole = await server.inject({ url: roleUrl, headers });
    expect(memberRole.statusCode).toBe(200);
    expect(memberRole.json()).toEqual(roleSummary);
    expect((await server.inject({ method: "POST", url: roleUrl + "/customize", headers })).json()).toEqual({ ok: true });
    const ownRole = (await server.inject({ url: roleUrl })).json();
    expect(ownRole).toMatchObject({ ...roleSummary, role: { own: roleText }, body: expect.stringContaining("本人给评审的私有指令"),
      memories: [{ id: roleMemory.id }], proposals: [{ id: proposal, status: "pending" }] });
    expect((await server.inject({ method: "POST", url: roleUrl + "/customize" })).json()).toEqual({ raw: roleText });
  } finally { await server.close(); app.db.close(); }
});

it("整机诊断仅本人可读，旧 settings.manage 权限不能读取私有失败运行和设备地址", async () => {
  const app = await testApp();
  await saveRole(app, { id: "settings-admin", name: "设置管理", scope: "global", permissions: ["settings.manage"] });
  await createUser(app, { id: "manager", name: "成员", role: "settings-admin" });
  const headers = { authorization: "Bearer " + await createApiToken(app, "manager") };
  savePeers(app, [{ id: "device", url: "https://device.example.org", token: "fixture", addedAt: "2026-01-01" }]);
  await run(app.db, "insert into runs(id,kind,status,title,error,space_id,user_id,created_at) values('past','agent','failed','私有任务','示例错误','personal','owner','2026-01-01')");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    expect((await server.inject({ url: "/api/settings?section=system", headers })).statusCode).toBe(200);
    const url = "/api/diag";
    const member = await server.inject({ url, headers });
    expect(member.statusCode).toBe(403);
    expect(member.json()).not.toHaveProperty("recentFailures");
    expect(member.json()).not.toHaveProperty("peers");
    const owner = await server.inject({ url });
    expect(owner.statusCode).toBe(200);
    expect(owner.json()).toMatchObject({
      home: app.home, recentFailures: [{ title: "私有任务", error: "示例错误" }],
      peers: [{ id: "device", url: "https://device.example.org" }],
    });
  } finally { await server.close(); app.db.close(); }
});

it("checks section grants on the card APIs and omits host settings from member responses", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await createUser(app, { id: "cards", name: "成员" });
    const headers = { authorization: "Bearer " + await createApiToken(app, "cards") };
    const get = (url: string) => server.inject({ url, headers });
    for (const route of Object.values(ownerControls).flat()) expect(ROUTE_RULES[route], route).toBe("owner");
    const groups = {
      AI: ["ai", "/api/ai", "/api/agents/load"],
      knowledge: ["knowledge", "/api/storage", "/api/search/providers", "/api/lark/captured", "/api/lark/wiki-crawls"],
      assistant: ["assistant", "/api/schedules", "/api/replays", "/api/mentions"],
      channels: ["channels", "/api/desktop"],
      members: ["members", "/api/auth/providers"],
    };
    for (const [area, ...urls] of Object.values(groups)) {
      for (const url of urls) expect((await get(url)).statusCode, url).toBe(403);
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('cards',?,'global','','allow','0','owner')", `settings.${area}.view`);
      for (const url of urls) expect((await get(url)).statusCode, url).toBe(200);
    }
    await createSpace(app, { id: "proj", name: "项目" });
    await addMember(app, "proj", "cards", "reader");
    for (const id of ["shown", "hidden"]) {
      const src = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: `lark:${id}`, title: id, text: "一段聊天" });
      await run(app.db, "insert into lark_cursors(chat_id,name) values(?,?)", id, id);
      if (id === "hidden") await run(app.db, "update sources set visibility='restricted' where id=?", src.id);
    }
    expect((await get("/api/lark/captured")).json().chats.map((c: {chatId: string}) => c.chatId)).toEqual(["shown"]);
    app.config.ai.providers = [{ id: "demo", name: "测试", kind: "openai", baseUrl: "https://example.com/private", backends: [] }];
    expect((await get("/api/ai")).json().providers[0]).toEqual({ id: "demo", name: "测试", kind: "openai", hasKey: false, keyHint: "" });
    app.config.guard.modelDir = "private-model-directory";
    app.config.documents.doclingArtifacts = "private-model-directory";
    app.config.rerank.model = "private-model-directory";
    expect((await get("/api/settings")).body).not.toContain("private-model-directory");
    expect((await get("/api/settings?section=ai")).json().agents[0]).not.toHaveProperty("command");
    const restricted = await server.inject({ method: "PUT", url: "/api/ai/keys/demo", headers, payload: { key: null } });
    expect(restricted.statusCode).toBe(403);
  } finally { await server.close(); app.db.close(); }
});
