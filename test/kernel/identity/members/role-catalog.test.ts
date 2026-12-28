import { afterAll, beforeAll, expect, it } from "vitest";
import type { HTTPMethods } from "fastify";
import { modules, setModulesForTests, syncModules } from "../../../../src/kernel/modules/host.ts";
import { capabilityAccess, capabilityCatalog, declaredCapability, type Capability, type Override } from "../../../../src/kernel/identity/capabilities.ts";
import { can, GLOBAL_PERMS, SPACE_PERMS, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { createApiToken, addMember, createUser } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { run } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { ROUTE_RULES } from "../../../../src/kernel/identity/routes.ts";
import { setAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { memberToolAccess } from "../../../../src/kernel/identity/tools.ts";
import { toolList } from "../../../../src/kernel/tools/catalog.ts";
import { testApp } from "../../../helpers.ts";

declare module "../../../../src/kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "sample.all.view": true; "sample.detail.view": true }
}

const app = await testApp();
let server: Awaited<ReturnType<typeof startServer>>, token: string;
beforeAll(async () => {
  setModulesForTests([...modules(), { id: "sample", label: "示例", description: "测试",
    capabilities: {
      "sample.all.view": ["global", "查看全体统计", "只看数字", { explicitOnly: true }],
      "sample.detail.view": ["space", "核对", "需单独授权", { observerDefault: false, legacySpacePermission: "wiki.write", denyOnMirror: true }],
    },
  }]);
  syncModules({});
  token = await createApiToken(app, "owner", "test");
  server = await startServer(app, { port: 0, quiet: true });
});
afterAll(async () => { await server?.close(); setModulesForTests(); syncModules({}); app.db.close(); });
const request = (method: HTTPMethods, url: string, payload?: object) => server.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });

it("角色页所有可选项可以创建、修改和去重，未知项、错误作用域、助手专属开关不让新增", async () => {
  const url = "/api/access/roles";
  const catalog = (await request("GET", "/api/capabilities")).json<Awaited<ReturnType<typeof capabilityCatalog>>>();
  expect(catalog.filter(c => c.assignment === "member-assist").map(c => c.key).sort()).toEqual(["listen.own", "skills.own"]);
  const all = [...new Set([...Object.keys(GLOBAL_PERMS), ...Object.keys(SPACE_PERMS).map(p => p + "@*"), ...catalog.filter(c => c.assignment === "role").map(c => c.key)])];
  expect(all.length).toBeGreaterThan(60);
  const role = { id: "all-keys", name: "全部可选项", scope: "global", permissions: [...all, all[0]] };
  expect((await request("POST", url, role)).json().permissions).toEqual(all);
  expect((await request("PUT", url + "/all-keys", { permissions: role.permissions })).json().permissions).toEqual(all);
  const space = [...new Set([...Object.keys(SPACE_PERMS), ...catalog.filter(c => c.scope === "space" && c.assignment === "role").map(c => c.key)])];
  expect((await request("POST", url, { ...role, id: "space-keys", scope: "space", permissions: space })).json().permissions).toEqual(space);
  for (const key of ["sample.all.view", "users.manage", "space.read@*", "unknown.value"])
    expect((await request("PUT", url + "/space-keys", { permissions: [...space, key] })).statusCode).toBe(400);
  for (const key of ["listen.own", "skills.own", "*", "constructor", "unknown.value"])
    expect((await request("PUT", url + "/all-keys", { permissions: [...all, key] })).statusCode).toBe(400);
  // A pre-existing role with an old no-op assist checkbox still round trips.
  await run(app.db, "update roles set permissions=? where id=?", JSON.stringify(["listen.own", "sample.all.view"]), "all-keys");
  expect((await request("PUT", url + "/all-keys", { name: "保留旧配置" })).json().permissions).toEqual(["listen.own", "sample.all.view"]);
});

it("新角色的名称简写重合时分开保存，原角色的成员保留原权限", async () => {
  const url = "/api/access/roles";
  const first = { name: "项目 A 查阅", scope: "space", permissions: ["space.read"] };
  const second = { ...first, name: "项目 A 维护", permissions: ["space.read", "space.manage"] };
  const original = (await request("POST", url, first)).json();
  const space = "role-project";
  const user = (await createUser(app, { id: "role-reader", name: "小林" })).id;
  await createSpace(app, { id: space, name: "项目 A" });
  await addMember(app, space, user, original.id);
  const created = (await request("POST", url, second)).json();
  expect(created).toMatchObject(second);
  expect(created.id).not.toBe(original.id);
  const roles = (await request("GET", url)).json().roles;
  expect(roles).toContainEqual(original);
  expect(roles).toContainEqual(created);
  expect(await can(app, user, "space.manage", space)).toBe(false);
});

it("显式指定重复角色 ID 时拒绝新建，仍能按 ID 编辑", async () => {
  const url = "/api/access/roles";
  const role = { id: "project-role", name: "项目组", scope: "global", permissions: ["spaces.create"] };
  expect((await request("POST", url, role)).statusCode).toBe(200);
  expect((await request("POST", url, { ...role, permissions: [] })).statusCode).toBe(409);
  const copy = await request("POST", url, { name: "Project Role", scope: "global", permissions: [] });
  expect(copy.json().id).not.toBe(role.id);
  expect((await request("PUT", url + "/" + role.id, { name: "技术组" })).json()).toMatchObject({ ...role, name: "技术组" });
});

it("权限清单与预设、空间旧权限、显式授予、只读空间和模块开关一致", async () => {
  for (const [id, role] of [["reader-test", "observer"], ["editor-test", "member"], ["admin-test", "admin"]]) await createUser(app, { id, name: id, role });
  await createSpace(app, { id: "catalog-space", name: "示例" });
  for (const id of ["editor-test", "reader-test"]) await addMember(app, "catalog-space", id, "editor");
  const grants = async (user: string, cap: Capability, space?: string) => (await capabilityAccess(app, user, space ?? null)).source(cap, space);
  expect((await capabilityCatalog(app)).find(c => c.key === "sample.all.view")).toMatchObject({ assignment: "role", explicitOnly: true });
  expect(await grants("reader-test", "sample.all.view")).toBeNull();
  expect(await grants("reader-test", "sample.detail.view", "catalog-space")).toBeNull();
  expect(await grants("editor-test", "sample.detail.view", "catalog-space")).toBe("spaceRole");
  expect(await grants("admin-test", "sample.detail.view", "catalog-space")).toBe("preset");
  expect(await grants("admin-test", "schedules.run")).toBe("preset"); // agents.manage
  expect(await grants("reader-test", "schedules.run")).toBeNull();
  const { id } = await saveRole(app, { id: "explicit-stats", name: "统计", scope: "global", permissions: ["sample.all.view", "settings.members"] });
  await createUser(app, { id: "stats-test", name: "统计", role: id });
  expect(await grants("stats-test", "sample.all.view")).toBe("preset");
  expect(await grants("stats-test", "settings.members.view")).toBe("preset");
  expect((await capabilityCatalog(app)).find(c => c.key === "settings.members.view")?.presets).toContain(id);
  const denyManage = await request("PUT", "/api/members/stats-test/capabilities", { preset: id, overrides: [
    { capability: "settings.members", effect: "deny", scope_kind: "global", scope_id: "" },
  ] });
  expect(denyManage.statusCode).toBe(200);
  expect(await grants("stats-test", "settings.members.view")).toBeNull();
  await run(app.db, "update spaces set settings=? where id=?", JSON.stringify({ mirror: { peer: "demo" } }), "catalog-space");
  expect(await grants("editor-test", "sample.detail.view", "catalog-space")).toBeNull();
  app.config.members.ownerSeesPersonal = true;
  expect((await capabilityAccess(app, "owner")).range("sources.digest")).not.toContain("catalog-space");
  expect(await grants("owner", "sample.detail.view", "catalog-space")).toBeNull();
  syncModules({ modules: { disabled: ["sample"] } });
  try {
    expect(await grants("stats-test", "sample.all.view")).toBeNull();
    expect((await capabilityCatalog(app)).some(c => c.key === "sample.all.view")).toBe(false);
    expect((await saveRole(app, { id, scope: "global", name: "仍可保存", permissions: ["sample.all.view"] })).permissions).toEqual(["sample.all.view"]);
  } finally { syncModules({}); }
  expect(await grants("stats-test", "sample.all.view")).toBe("preset");
});

it("目录里写的“谁带上谁”和真正判断时给的一样", async () => {
  const space = "implied-space";
  await createSpace(app, { id: space, name: "示例二" });
  const roleKeys = [...Object.keys(GLOBAL_PERMS), ...Object.keys(SPACE_PERMS).map(p => p + "@*"), "settings.members"];
  const id = (await saveRole(app, { id: "implied", name: "对照", scope: "global", permissions: [] })).id;
  await createUser(app, { id: "implied-test", name: "对照", role: id });
  for (const key of roleKeys) {
    // Reading comes first for anything of a space, so it is always there beside the permission under test.
    await saveRole(app, { id, name: "对照", scope: "global", permissions: ["space.read@*", key] });
    const held = ["space.read", key.replace(/@\*$/, "")];
    const access = await capabilityAccess(app, "implied-test");
    for (const c of (await capabilityCatalog(app)).filter(c => c.assignment === "role" && c.key !== key)) {
      const said = c.everyone || c.includedIn.some(p => held.includes(p));
      expect(!!access.source(c.key, c.scope === "space" ? space : undefined), `${key} → ${c.key}`).toBe(said);
    }
  }
});

it("每条启用的接口权限和工具分组都引用目录里声明的权限", () => {
  const known = (key: string) => !!declaredCapability(key) || Object.hasOwn(GLOBAL_PERMS, key) || Object.hasOwn(SPACE_PERMS, key);
  for (const [route, rule] of Object.entries(ROUTE_RULES)) {
    if (typeof rule !== "object") continue;
    for (const value of ["cap", "g", "s", "visible"] as const)
      if (value in rule) expect(known((rule as Record<string, string>)[value]), route + " " + value).toBe(true);
  }
  for (const mod of modules()) for (const group of mod.toolGroups ?? [])
    expect(group.capability === "owner" || known(group.capability), group.id + ": " + group.capability).toBe(true);
});

it("七项日常工具随成员提问权开放和收回，访客、观察者和服务账号单有提问权也不能用", async () => {
  const daily = ["request_command_approval", "wake", "lark_react", "ui_page", "learning_progress", "create_card", "set_learning_goal"];
  const available = async (id: string) => {
    const check = await memberToolAccess(app, id);
    const tools: string[] = [];
    for (const name of daily) if (!("deniedCapability" in await check(name))) tools.push(name);
    return tools;
  };
  for (const role of ["member", "admin", "viewer", "observer", "service"]) {
    const preset = role === "service" ? "member" : role;
    const { id } = await createUser(app, { id: "daily-" + role, name: role, role: preset });
    if (role === "service") await run(app.db, "update users set kind='service' where id=?", id);
    const ordinary = role === "member" || role === "admin";
    expect(await available(id), role).toEqual(ordinary ? daily : []);
    const overrides = [{ capability: "ask.send", scope_kind: "global", scope_id: "", effect: ordinary ? "deny" : "allow" }];
    expect((await request("PUT", `/api/members/${id}/capabilities`, { preset, overrides })).statusCode, role).toBe(200);
    expect(await can(app, id, "ask.send"), role).toBe(!ordinary);
    expect(await available(id), role).toEqual([]);
  }
});

it("独立授权的业务权限逐项保存、替换和收回，不连带其他操作、成员或空间", async () => {
  const entries = (await capabilityCatalog(app)).filter(c => c.explicitOnly && !c.includedIn.length);
  const id = "grant-member", other = "grant-other", admin = "grant-admin";
  for (const user of [id, other, admin])
    await createUser(app, { id: user, name: user, role: user === admin ? "admin" : "member" });
  const target = "grant-space", neighbor = "grant-neighbor";
  for (const space of [target, neighbor]) {
    await createSpace(app, { id: space, name: space });
    for (const user of [id, other, admin]) await addMember(app, space, user, "reader");
  }
  const held = async (user: string, space: string) => {
    const access = await capabilityAccess(app, user);
    return entries.filter(c => access.source(c.key, c.scope === "space" ? space : undefined)).map(c => c.key);
  };
  const save = async (overrides: Override[], preset = "member") => {
    const result = await request("PUT", `/api/members/${id}/capabilities`, { preset, overrides });
    expect(result.statusCode, result.body.slice(0, 200)).toBe(200);
  };
  expect(entries.some(c => c.scope === "space")).toBe(true);
  expect(entries.some(c => c.scope === "global")).toBe(true);
  for (const user of [id, other, admin]) expect(await held(user, target)).toEqual([]);
  for (const { key, scope } of entries) {
    await save([{ capability: key, effect: "allow", scope_kind: scope, scope_id: scope === "space" ? target : "" }]);
    expect(await held(id, target), key).toEqual([key]);
    expect(await held(id, neighbor), key).toEqual(scope === "space" ? [] : [key]);
    expect(await held(other, target), key).toEqual([]);
  }
  await save([]);
  expect(await held(id, target)).toEqual([]);
  const keys = entries.map(c => c.key);
  const role = await saveRole(app, { id: "grant-role", name: "业务授权", scope: "global", permissions: keys });
  await save([], role.id);
  expect(await held(id, target)).toEqual(keys);
  await save(keys.map(capability => ({ capability, scope_kind: "global", scope_id: "", effect: "deny" })), role.id);
  expect(await held(id, target)).toEqual([]);
});

it("工具拒绝时指出缺的前置权限和目标范围，不让成员重复申请已有权限", async () => {
  const id = "grant-hints";
  await createUser(app, { id, name: "成员" });
  const check = async (permissions: string[]) => {
    const role = await saveRole(app, { id: "hint-role", name: "查看权限提示", scope: "global", permissions });
    expect((await request("PUT", `/api/members/${id}/capabilities`, { preset: role.id, overrides: [] })).statusCode).toBe(200);
    return memberToolAccess(app, id);
  };
  const given = ["ask.send", "browser.view", "browser.replay", "browser.login.manage", "lark.backfill"];
  const access = await check(given);
  for (const [name, key, label] of [
    ["browser_tabs_propose", "browser.overview", "查看全部标签页"],
    ["browser_replay", "browser.read", "读取网页"],
    ["browser_login_propose", "browser.login.view", "查看浏览器登录档案"],
    ["browser_login_switch", "browser.login.view", "查看浏览器登录档案"],
    ["set_lark_backfill", "connector.use", "连接飞书等平台"],
    ["peer_read", "peers.pull", "镜像空间"],
    ["code_git_action", "coding.commit", "推送代码"],
    ["read_ledger", "studies.view", "查看研究"],
  ]) expect(await access(name), name).toMatchObject({ deniedCapability: key, reason: expect.stringContaining(label) });
  const read = await check([...given, "browser.read"]);
  expect(await read("browser_replay")).toMatchObject({ deniedCapability: "browser.act", reason: expect.stringContaining("操作网页") });
  const ready = await check([...given, "browser.read", "browser.act", "browser.overview", "browser.login.view", "connector.use"]);
  for (const name of ["browser_tabs_propose", "browser_replay", "browser_login_switch", "set_lark_backfill"])
    expect(await ready(name)).not.toHaveProperty("deniedCapability");
});

it("给普通成员逐项配置业务权限后，所有内置工具都有可用的授权路径", async () => {
  const catalog = await capabilityCatalog(app);
  const grants = [...Object.keys(GLOBAL_PERMS), ...Object.keys(SPACE_PERMS).map(p => p + "@*"),
    ...catalog.filter(c => c.assignment === "role").map(c => c.key)];
  const role = await saveRole(app, { id: "tool-access", name: "工具验证", scope: "global", permissions: [...new Set(grants)] });
  const { id } = await createUser(app, { id: "tool-member", name: "小林", role: role.id });
  await createSpace(app, { id: "tool-repo", name: "示例代码库", kind: "repo" });
  await createSpace(app, { id: "tool-mirror", name: "示例镜像" });
  await run(app.db, "update spaces set settings=? where id=?", JSON.stringify({ mirror: { peer: "demo" } }), "tool-mirror");
  await setAssist(app, { people: { [id]: { listen: true, skills: true } } });
  const previous = app.config.web.search.members;
  try {
    app.config.web.search.members = "all";
    const check = await memberToolAccess(app, id);
    const refused: string[] = [];
    const tools = toolList();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) if ("deniedCapability" in await check(tool.name)) refused.push(tool.name);
    expect(refused).toEqual([]);
  } finally {
    app.config.web.search.members = previous;
  }
});
