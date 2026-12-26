import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { testApp as openTestApp } from "../../helpers.ts";
import { createSpace, findSpace, getSpace, updateSpace } from "../../../src/core/spaces.ts";
import { saveAgentSpec, saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { listMcpServers, saveMcpServer } from "../../../src/kernel/agent/mcp-servers.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { manifestSchema } from "../../../src/kernel/modules/plugins/registry.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { packPlugin } from "../../../src/kernel/modules/plugins/pack.ts";
import { savePluginSettings, settingFieldSchema } from "../../../src/kernel/modules/plugins/settings.ts";
import { installPlugin, removeInstalled } from "../../../src/kernel/modules/plugins/install.ts";
import { describePlugin, forgetPlugin, getPlugin, loadPlugins, reloadPlugin, setPluginEnabled, trustPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { deleteRule, getRule, listRules, saveRule } from "../../../src/loops/rules/store.ts";

const ids = new Set<string>();
const apps: Awaited<ReturnType<typeof openTestApp>>[] = [];
async function testApp() { const app = await openTestApp(); apps.push(app); return app; }
afterEach(() => {
  for (const id of ids) forgetPlugin(id); ids.clear();
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const rule = { name: "项目 A 提醒", description: "项目 A 有新消息时通知本人", judge: "ai" as const, actions: [{ type: "notify" as const }] };
const secretFields = [settingFieldSchema.parse({ key: "token", label: "密钥", type: "text", secret: true })];
function fixture(app: Awaited<ReturnType<typeof testApp>>, id: string, manifest: string, files: Record<string, string> = {}) {
  ids.add(id);
  const dir = join(app.home, "plugins", id);
  for (const [file, raw] of Object.entries({ "plugin.yaml": `id: ${id}\nname: 示例商城\n${manifest}`, ...files })) {
    mkdirSync(join(dir, file, ".."), { recursive: true }); writeFileSync(join(dir, file), raw);
  }
  return dir;
}

describe("场景包与插件带来的配置", () => {
  it("空间只导出结构；按清单顺序创建、挂包内技能，档案和停用规则一起落到空间；停用和卸载保留空间", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project", description: "项目 A 的范围" });
    await createSpace(app, { id: "project-notes", name: "项目 A 笔记", kind: "topic" });
    await updateSpace(app, "project-notes", { settings: { skills: ["guide"], chatIds: ["private-chat-marker"], custom: "private-settings-marker" } });
    writeFileSync(join(app.libraryDir, "project-notes/wiki/private.md"), "private-page-marker");
    await saveSkill(app, { name: "guide", description: "项目 A 做法", body: "先查材料。" });
    saveAgentSpec(app, { name: "helper", description: "项目 A", space: "project-notes", skills: ["guide"], prompt: "查资料。" }, "user");
    const r = await saveRule(app, { ...rule, spaceId: "project-notes", actions: [{ type: "agent", spec: "helper", space: "project-notes", task: "查项目 A" }] }, "user", "owner");
    const packed = await packPlugin(app, { id: "spacepack", name: "示例商城", spaces: ["project-notes", "project-a"], skills: ["guide"], agents: ["helper"], rules: [r.id] });
    expect(packed.warnings).toEqual([]);
    const manifest = YAML.parse(readFileSync(join(packed.dir, "plugin.yaml"), "utf8"));
    expect(manifest.spaces).toEqual([
      { id: "project-notes", name: "项目 A 笔记", kind: "topic", description: "", skills: ["guide"] },
      { id: "project-a", name: "项目 A", kind: "project", description: "项目 A 的范围", skills: [] },
    ]);
    expect(JSON.stringify(manifest)).not.toContain("private-");
    expect(existsSync(join(packed.dir, "project-notes"))).toBe(false);
    const receiver = await testApp(), order: string[] = [];
    receiver.events.on("event", (e) => { if (e.type === "changed" && e.entity === "space") order.push(e.id); });
    const installed = await installPlugin(receiver, packed.dir); ids.add(installed.id);
    await reloadPlugin(receiver, installed.id);
    expect([...new Set(order)]).toEqual(["project-notes", "project-a"]);
    expect(await getSpace(receiver, "project-notes")).toMatchObject({ parentId: null, rootPath: null, settings: { skills: ["guide"] } });
    expect(existsSync(join(receiver.libraryDir, "_skills/guide/SKILL.md"))).toBe(true);
    expect(getPlugin(installed.id).specs[0].space).toBe("project-notes");
    expect((await listRules(receiver))[0]).toMatchObject({ spaceId: "project-notes", enabled: false, actions: [{ type: "agent", space: "project-notes", spec: "spacepack-helper" }] });
    expect((await describePlugin(getPlugin(installed.id))).spaces.every((s) => s.created && s.status === "已创建")).toBe(true);
    await reloadPlugin(receiver, installed.id);
    expect((await describePlugin(getPlugin(installed.id))).spaces.every((s) => s.created)).toBe(true);
    const created = await getSpace(receiver, "project-notes");
    await setPluginEnabled(receiver, installed.id, false);
    expect(await getSpace(receiver, "project-notes")).toEqual(created);
    forgetPlugin(installed.id); await removeInstalled(receiver, installed.id);
    expect(await getSpace(receiver, "project-notes")).toEqual(created);
  });

  it("空间清单忽略未知字段，parent 不会设置仓库归属", async () => {
    const app = await testApp();
    const manifest = { space: { id: "legacy", name: "旧空间", parent: "notes" }, spaces: [{ id: "notes", name: "项目笔记", parent: "legacy" }] };
    const parsed = manifestSchema.parse({ id: "ignoredfields", name: "示例", ...manifest });
    expect(parsed.space).not.toHaveProperty("parent");
    expect(parsed.spaces[0]).not.toHaveProperty("parent");
    fixture(app, "ignoredfields", YAML.stringify(manifest));
    await reloadPlugin(app, "ignoredfields");
    for (const id of ["legacy", "notes"]) expect((await getSpace(app, id)).parentId).toBeNull();
    for (const space of (await describePlugin(getPlugin("ignoredfields"))).spaces) expect(space).not.toHaveProperty("parent");
  });

  it("已有同 id 空间完整保留并报告，停用时不建空间，旧 space 和 spaces 一起生效", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "本人项目", kind: "learning", description: "本人说明" });
    await updateSpace(app, "project-a", { settings: { skills: ["owner-guide"], custom: true } });
    const before = await getSpace(app, "project-a");
    app.config.plugins.disabled.push("existingpack");
    fixture(app, "existingpack", YAML.stringify({ space: { id: "legacy", name: "旧空间" }, spaces: [{ id: "project-a", name: "包里项目", kind: "project", skills: ["guide"] }], skills: ["guide"] }), { "skills/guide/SKILL.md": "---\ndescription: 示例\n---\n查材料。" });
    await reloadPlugin(app, "existingpack");
    expect(await findSpace(app, "legacy")).toBeNull();
    expect((await describePlugin(getPlugin("existingpack"))).spaces[0].status).toBe("等待启用");
    await setPluginEnabled(app, "existingpack", true);
    expect(await getSpace(app, "project-a")).toEqual(before);
    expect((await getSpace(app, "legacy")).name).toBe("旧空间");
    expect((await describePlugin(getPlugin("existingpack"))).spaces[1]).toMatchObject({ created: false, existing: true, status: "已有同名空间，没有改动" });
    await reloadPlugin(app, "existingpack");
    await setPluginEnabled(app, "existingpack", false);
    expect(await getSpace(app, "project-a")).toEqual(before);
    expect((await describePlugin(getPlugin("existingpack"))).spaces[1].existing).toBe(true);
  });

  it("拒绝个人、代码仓库和临时工作区，失败不写出包", async () => {
    const app = await testApp();
    await createSpace(app, { id: "repo-a", name: "代码 A", kind: "repo", rootPath: app.home });
    await createSpace(app, { id: "temp-a", name: "临时 A", kind: "worktree" });
    for (const [space, message] of [["personal", "个人空间不能打包"], ["repo-a", "代码仓库空间不能打包"], ["temp-a", "这种空间不能打包"]]) {
      await expect(() => packPlugin(app, { id: "blockedspace", name: "示例", spaces: [space] })).rejects.toThrow(message);
      expect(existsSync(join(app.home, "plugins-out/blockedspace"))).toBe(false);
    }
  });

  it("清单拒绝包外技能、重复 id 和不规范 id，两个空间字段共用检查", () => {
    const base = { id: "badspacepack", name: "示例" }, space = { id: "project-a", name: "项目 A" };
    expect(() => manifestSchema.parse({ ...base, spaces: [{ ...space, skills: ["missing"] }] })).toThrow(/技能.*不在本包中/);
    expect(() => manifestSchema.parse({ ...base, space, spaces: [space] })).toThrow(/不能重复/);
    for (const key of ["space", "spaces"]) for (const id of ["_reserved", "../escape", "UPPER", "", "..", "a".repeat(81)])
      expect(() => manifestSchema.parse({ ...base, [key]: key === "space" ? { ...space, id } : [{ ...space, id }] })).toThrow();
    expect(() => manifestSchema.parse({ ...base, spaces: [{ ...space, kind: "repo" }] })).toThrow();
  });

  it("未带走的空间和挂载技能逐项提示名字", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A" });
    await createSpace(app, { id: "notes", name: "项目笔记" });
    await updateSpace(app, "notes", { settings: { skills: ["unpacked-guide"] } });
    saveAgentSpec(app, { name: "helper", description: "示例", space: "project-a", prompt: "查资料。" }, "user");
    const r = await saveRule(app, { ...rule, spaceId: "project-a", actions: [{ type: "agent", spec: "helper", space: "project-a", task: "查一下" }] }, "user", "owner");
    const packed = await packPlugin(app, { id: "omittedspaces", name: "示例", spaces: ["notes"], agents: ["helper"], rules: [r.id] });
    expect(packed.warnings).toHaveLength(3);
    expect(packed.warnings).toEqual(expect.arrayContaining([expect.stringContaining("unpacked-guide"), expect.stringContaining("档案 helper 引用了未打包的空间 项目 A（project-a）"), expect.stringContaining("所属空间 项目 A（project-a）")]));
    const manifest = YAML.parse(readFileSync(join(packed.dir, "plugin.yaml"), "utf8"));
    expect(manifest.spaces[0]).not.toHaveProperty("parent");
    expect(manifest.spaces[0].skills).toEqual([]);
    const data = YAML.parse(readFileSync(join(packed.dir, "rules/rule-1.yaml"), "utf8"));
    expect(data.spaceId).toBeUndefined(); expect(data.actions[0].space).toBeUndefined();
  });

  it("导入保留接收方已有的空间，动作里未知空间仍去掉", async () => {
    const app = await testApp();
    fixture(app, "knownspace", "rules: [first]\n", { "rules/first.yaml": YAML.stringify({ ...rule, spaceId: "personal", actions: [{ type: "agent", spec: "assistant", space: "personal", task: "查一下" }, { type: "agent", spec: "assistant", space: "missing", task: "再查一下" }] }) });
    await reloadPlugin(app, "knownspace");
    expect((await listRules(app))[0].spaceId).toBe("personal");
    expect((await listRules(app))[0].actions[0]).toHaveProperty("space", "personal");
    expect((await listRules(app))[0].actions[1]).not.toHaveProperty("space");
  });

  it("规则只导入一次且停用，保留来源；删除后重载和重装也不重建", async () => {
    const app = await testApp();
    fixture(app, "packrules", "rules: [first]\n", { "rules/first.yaml": YAML.stringify({ ...rule, enabled: true, id: "foreign", createdBy: "agent" }) });
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
    const imported = (await listRules(app))[0];
    expect(imported).toMatchObject({ enabled: false, createdBy: "user", origin: { plugin: "packrules", name: "示例商城", file: "first" } });
    expect(imported.id).not.toBe("foreign");
    await saveRule(app, { ...imported, temporary: undefined, enabled: true }, "user", "owner");
    await setPluginEnabled(app, "packrules", false);
    expect((await listRules(app))[0]).toMatchObject({ enabled: true, origin: imported.origin });
    await setPluginEnabled(app, "packrules", true);
    expect(await listRules(app)).toHaveLength(1);
    await deleteRule(app, imported.id);
    forgetPlugin("packrules");
    await reloadPlugin(app, "packrules");
    expect(await listRules(app)).toHaveLength(0);
    expect((await describePlugin(getPlugin("packrules"))).rules[0]).toMatchObject({ id: null, created: true });
  });

  it("关掉规则仍导入插件的 MCP，重开规则后再导入停用的任务规则", async () => {
    const app = await testApp();
    fixture(app, "packpaused", "rules: [first]\nmcp: { search: { url: https://search.example/mcp } }\n", { "rules/first.yaml": YAML.stringify(rule) });
    syncModules({ modules: { disabled: ["rules"] } });
    try {
      const plugin = await reloadPlugin(app, "packpaused");
      expect(plugin.rules[0]).toMatchObject({ created: false, error: null });
      expect(listMcpServers(app)).toMatchObject([{ name: "packpaused-search" }]);
    } finally { syncModules({}); }
    await reloadPlugin(app, "packpaused");
    expect(await listRules(app)).toMatchObject([{ enabled: false, origin: { plugin: "packpaused", file: "first" } }]);
  });

  it("URL MCP 保留未填的密钥名，命令 MCP 等信任；短名解析，不覆盖已有服务", async () => {
    const app = await testApp();
    fixture(app, "packmcp", `agents: [helper]\nmcp:\n  search:\n    url: https://search.example/mcp\n    headers: [Authorization]\n    readOnly: true\n  local:\n    command: npx\n    args: [-y, some-mcp-server]\n    env: [API_KEY]\n`, { "agents/helper.md": "---\ndescription: 查项目 A\nmcpServers: [search, local]\n---\n查资料。" });
    await reloadPlugin(app, "packmcp");
    expect(getPlugin("packmcp").specs[0].mcpServers).toEqual(["packmcp-search", "packmcp-local"]);
    expect(listMcpServers(app)).toEqual([expect.objectContaining({ name: "packmcp-search", secrets: [{ name: "Authorization", set: false }] })]);
    expect(getPlugin("packmcp").trust).toBe("required");
    expect((await describePlugin(getPlugin("packmcp"))).permissions.services).toContain("npx -y some-mcp-server");
    await trustPlugin(app, "packmcp");
    expect(listMcpServers(app)).toHaveLength(2);
    await saveMcpServer(app, "packmcp-search", { url: "https://changed.example/mcp", secrets: { Authorization: "owner-key-value" } });
    await setPluginEnabled(app, "packmcp", false); await setPluginEnabled(app, "packmcp", true);
    expect(listMcpServers(app).find((s) => s.name === "packmcp-search")).toMatchObject({ url: "https://changed.example/mcp", secrets: [{ name: "Authorization", set: true }] });
    forgetPlugin("packmcp");
    expect(listMcpServers(app)).toHaveLength(2);
  });

  it("停用的插件不导入任何规则、技能或 MCP，启用后才加入", async () => {
    const app = await testApp(); app.config.plugins.disabled.push("packoff");
    fixture(app, "packoff", "rules: [first]\nskills: [guide]\nmcp: { search: { url: https://search.example/mcp } }\n", { "rules/first.yaml": YAML.stringify(rule), "skills/guide/SKILL.md": "---\ndescription: 示例\n---\n项目 A" });
    await reloadPlugin(app, "packoff");
    expect(await listRules(app)).toHaveLength(0); expect(listMcpServers(app)).toHaveLength(0);
    expect(existsSync(join(app.libraryDir, "_skills", "guide", "SKILL.md"))).toBe(false);
    await setPluginEnabled(app, "packoff", true);
    expect(await listRules(app)).toHaveLength(1); expect(listMcpServers(app)).toHaveLength(1);
  });

  it("导出完整技能、档案和停用规则；MCP 只有名字，遗漏依赖给提醒；本地安装是副本", async () => {
    const app = await testApp();
    await saveSkill(app, { name: "guide", description: "项目 A 做法", body: "先查材料。", files: { "references/steps.md": "逐项核对。" } });
    saveAgentSpec(app, { name: "helper", description: "项目 A", skills: ["guide", "other"], mcpServers: ["search", "unpacked"], prompt: "查资料。" }, "user");
    await saveMcpServer(app, "search", { url: "https://search.example/mcp", secrets: { Authorization: "sample-secret-value" }, readOnly: true });
    const r = await saveRule(app, rule, "user", "owner");
    const packed = await packPlugin(app, { id: "portable", name: "示例商城", agents: ["helper"], skills: ["guide"], rules: [r.id], mcp: ["search"] });
    expect(packed.dir).toBe(join(app.home, "plugins-out", "portable"));
    expect(packed.warnings).toHaveLength(2);
    const manifest = readFileSync(join(packed.dir, "plugin.yaml"), "utf8");
    expect(manifest).not.toContain("sample-secret-value");
    expect(YAML.parse(manifest).mcp.search.headers).toEqual(["Authorization"]);
    expect(readFileSync(join(packed.dir, "skills/guide/references/steps.md"), "utf8")).toBe("逐项核对。");
    const receiver = await testApp();
    const installed = await installPlugin(receiver, packed.dir); ids.add(installed.id);
    writeFileSync(join(packed.dir, "agents/helper.md"), "changed");
    expect(readFileSync(join(installed.dir, "agents/helper.md"), "utf8")).toContain("查资料。");
    expect(lstatSync(installed.dir).isSymbolicLink()).toBe(false);
    await reloadPlugin(receiver, installed.id);
    expect(getPlugin(installed.id).trust).toBe("none");
    // Only the servers the pack brings: a name among the receiver's own servers is not the pack's to use.
    expect(getPlugin(installed.id).specs[0].mcpServers).toEqual(["portable-search"]);
    expect(existsSync(join(receiver.libraryDir, "_skills/guide/references/steps.md"))).toBe(true);
  });

  it("扫描每行的密钥与用户目录，拒绝时没有输出；allow 只放行用户目录路径，已存密钥不能放行", async () => {
    const app = await testApp(); setKey(app.home, "demo", "stored-key-value");
    const files = { "steps.md": "参考 /Users/" + "example/work/" };
    await saveSkill(app, { name: "unsafe", description: "示例", body: "说明\nstored-key-value\n" + "/home/" + "example/notes/", files });
    const o = { id: "blocked", name: "示例", skills: ["unsafe"] };
    await expect(() => packPlugin(app, o)).rejects.toThrow(/skills\/unsafe\/SKILL.md:\d+：存储的密钥/);
    expect(existsSync(join(app.home, "plugins-out/blocked"))).toBe(false);
    const all = ["skills/unsafe/SKILL.md", "skills/unsafe/steps.md"];
    await expect(() => packPlugin(app, { ...o, allow: all })).rejects.toThrow(/存储的密钥（不能放行/);
    expect(existsSync(join(app.home, "plugins-out/blocked"))).toBe(false);
    await saveSkill(app, { name: "unsafe", description: "示例", body: "说明\n" + "/home/" + "example/notes/", files });
    await expect(() => packPlugin(app, { ...o, allow: ["skills/unsafe/SKILL.md"] })).rejects.toThrow(/steps.md/);
    const packed = await packPlugin(app, { ...o, allow: all });
    expect(packed.warnings).toEqual([expect.stringContaining("已按 --allow 放行 skills/unsafe/SKILL.md"), expect.stringContaining("已按 --allow 放行 skills/unsafe/steps.md")]);
  });

  it("规则里本人在这台机器上选的东西不带走：带脚本的规则不打包，空间、AI、完全访问去掉并提醒", async () => {
    const app = await testApp();
    const scripted = await saveRule(app, { ...rule, name: "带脚本", actions: [{ type: "script" as const, runtime: "node" as const, code: "return 1" }] }, "user", "owner");
    await expect(() => packPlugin(app, { id: "noscript", name: "示例", rules: [scripted.id] })).rejects.toThrow(/规则「带脚本」：带脚本的规则不随场景包走/);
    expect(existsSync(join(app.home, "plugins-out/noscript"))).toBe(false);
    const full = await saveRule(app, { ...rule, name: "周报", spaceId: "personal", actions: [{ type: "agent" as const, spec: "assistant", task: "写周报", fullAccess: true }, { type: "notify" as const }] }, "user", "owner");
    const packed = await packPlugin(app, { id: "weekly", name: "示例", rules: [full.id] });
    expect(packed.warnings).toEqual([expect.stringContaining("规则「周报」的所属空间")]);
    const out = YAML.parse(readFileSync(join(packed.dir, "rules/rule-1.yaml"), "utf8"));
    expect(out).toMatchObject({ name: "周报", enabled: false });
    expect(out.spaceId).toBeUndefined();
    expect(out.actions[0].fullAccess).toBeUndefined();
  });

  it("插件带来的规则：带脚本或转发的不创建并说明原因，完全访问和这里没有的空间、AI 去掉，其余照常导入", async () => {
    const app = await testApp();
    fixture(app, "mixed", "rules: [script, forward, full, plain]\n", {
      "rules/script.yaml": YAML.stringify({ ...rule, name: "脚本", actions: [{ type: "script", runtime: "node", code: "return 1" }] }),
      "rules/forward.yaml": YAML.stringify({ ...rule, name: "转发", trigger: { event: "message" }, actions: [{ type: "forward", to: { kind: "origin" } }] }),
      "rules/full.yaml": YAML.stringify({ ...rule, name: "完全访问", spaceId: "nowhere", actions: [{ type: "agent", spec: "assistant", task: "查一下", fullAccess: true, ai: { profile: "missing-backend" } }] }),
      "rules/plain.yaml": YAML.stringify(rule),
    });
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
    const brought = (await describePlugin(getPlugin("mixed"))).rules;
    expect(brought.map((r) => [r.file, !!r.id])).toEqual([["script", false], ["forward", false], ["full", true], ["plain", true]]);
    expect(brought[0].error).toContain("带脚本的规则不随场景包走");
    expect(brought[1].error).toContain("带转发的规则不随场景包走");
    const full = await getRule(app, brought[2].id!);
    expect(full.enabled).toBe(false);
    expect(full.spaceId).toBeUndefined();
    expect(full.actions[0]).not.toHaveProperty("fullAccess");
    expect(full.actions[0]).not.toHaveProperty("ai");
  });

  it.each(["a", "abc123", "abc1234"])("插件设置的短密钥 %s 出现在普通文本时仍可打包", async (value) => {
    const app = await testApp();
    await savePluginSettings(app, "otherplugin", secretFields, "owner", "personal", { token: value });
    const body = `普通文本示例：${value}。`;
    await saveSkill(app, { name: "sample", description: "示例", body });
    const packed = await packPlugin(app, { id: "shortkeypack", name: "示例", skills: ["sample"] });
    expect(packed.warnings).toEqual([]);
    expect(readFileSync(join(packed.dir, "skills/sample/SKILL.md"), "utf8")).toContain(body);
    expect(YAML.parse(readFileSync(join(packed.dir, "plugin.yaml"), "utf8")).settings).toEqual([]);
  });

  it.each(["abcdefgh", "opaque-plugin-key-value"])("插件设置的长密钥 %s 出现在文本时阻止打包，allow 也不放行", async (value) => {
    const app = await testApp();
    await savePluginSettings(app, "otherplugin", secretFields, "owner", "personal", { token: value });
    await saveSkill(app, { name: "unsafe", description: "示例", body: `普通文本示例：${value}。` });
    await expect(() => packPlugin(app, { id: "longkeypack", name: "示例", skills: ["unsafe"], allow: ["skills/unsafe/SKILL.md"] })).rejects.toThrow(/SKILL.md:\d+：存储的密钥/);
    expect(existsSync(join(app.home, "plugins-out/longkeypack"))).toBe(false);
  });

  it("插件设置的 JSON 密钥展开后仍拦截文本里的长密钥", async () => {
    const app = await testApp();
    const value = "json-plugin-key-value";
    await savePluginSettings(app, "otherplugin", secretFields, "owner", "personal", { token: JSON.stringify({ headers: { Authorization: value } }) });
    await saveSkill(app, { name: "unsafe", description: "示例", body: `普通文本示例：${value}。` });
    await expect(() => packPlugin(app, { id: "jsonkeypack", name: "示例", skills: ["unsafe"] })).rejects.toThrow(/SKILL.md:\d+：存储的密钥/);
    expect(existsSync(join(app.home, "plugins-out/jsonkeypack"))).toBe(false);
  });

  it("扫描 JSON 里的 MCP 密钥及 Windows 路径，不把值写进错误", async () => {
    const app = await testApp(); await saveMcpServer(app, "search", { url: "https://search.example/mcp", secrets: { Authorization: "header-key-value" } });
    await saveSkill(app, { name: "unsafe", description: "示例", body: "header-key-value\n" + ["C:", "Users", "example", "work", ""].join(String.fromCharCode(92)) });
    try { await packPlugin(app, { id: "scanwin", name: "示例", skills: ["unsafe"] }); throw new Error("没有拦截"); }
    catch (e) { expect((e as Error).message).toContain("用户目录绝对路径"); expect((e as Error).message).not.toContain("header-key-value"); }
  });

  it("拒绝存活插件目录、已有目录和无效 id", async () => {
    const app = await testApp();
    await expect(() => packPlugin(app, { id: "safeid", name: "示例", out: join(app.home, "plugins/safeid") })).rejects.toThrow(/plugins/);
    await expect(() => packPlugin(app, { id: "safeid", name: "示例", out: "plugins/safeid" })).rejects.toThrow(/plugins/);
    await expect(() => packPlugin(app, { id: "../escape", name: "示例" })).rejects.toThrow();
    const r = await packPlugin(app, { id: "safeid", name: "示例" });
    await expect(() => packPlugin(app, { id: "safeid", name: "示例", out: r.dir })).rejects.toThrow(/已存在/);
  });

  it("内嵌 MCP 转成清单，不把未存入密钥库的值打进档案；命令仍需信任", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "inlinehelper", description: "项目 A", tools: ["group:read", "-search"],
      mcp: { local: { command: "npx", args: ["some-mcp-server"], env: { API_KEY: "inline-value-never-exported" } } }, prompt: "查项目 A。" }, "user");
    const result = await packPlugin(app, { id: "inlinepack", name: "示例商城", agents: ["inlinehelper"] });
    const manifest = YAML.parse(readFileSync(join(result.dir, "plugin.yaml"), "utf8"));
    const agent = readFileSync(join(result.dir, "agents/inlinehelper.md"), "utf8");
    expect(JSON.stringify(manifest) + agent).not.toContain("inline-value-never-exported");
    expect(manifest.mcp["inline-1"]).toMatchObject({ command: "npx", env: ["API_KEY"] });
    expect(manifest.tools).not.toContain("search"); expect(manifest.tools).toContain("read_source");
    const receiver = await testApp(); const installed = await installPlugin(receiver, result.dir); ids.add(installed.id);
    await reloadPlugin(receiver, installed.id);
    expect(getPlugin(installed.id).trust).toBe("required");
    expect(listMcpServers(receiver)).toHaveLength(0);
  });

  it("跨行密钥也按起始行拦截", async () => {
    const app = await testApp(); setKey(app.home, "demo", "first-key-line\nsecond-key-line");
    await saveSkill(app, { name: "multiline", description: "示例", body: "前文\nfirst-key-line\nsecond-key-line\n后文" });
    await expect(() => packPlugin(app, { id: "multilinepack", name: "示例", skills: ["multiline"] })).rejects.toThrow(/SKILL.md:\d+：存储的密钥/);
    expect(existsSync(join(app.home, "plugins-out/multilinepack"))).toBe(false);
  });

  it("清单拒绝 MCP 值、双重传输和加前缀后超长的名字", async () => {
    expect(() => manifestSchema.parse({ id: "badmcp", name: "示例", mcp: { search: { url: "https://search.example/mcp", headers: { Authorization: "value" } } } })).toThrow();
    expect(() => manifestSchema.parse({ id: "badmcp", name: "示例", mcp: { search: { url: "https://search.example/mcp", command: "npx" } } })).toThrow();
    const app = await testApp();
    const long = "a".repeat(31);
    saveAgentSpec(app, { name: long, description: "示例", prompt: "项目 A" }, "user");
    await expect(() => packPlugin(app, { id: "abcdefghijklmnopqrstuvwx", name: "示例", agents: [long] })).rejects.toThrow(/48/);
    expect(existsSync(join(app.home, "plugins-out/abcdefghijklmnopqrstuvwx"))).toBe(false);
  });

  it("输出路径经过 junction 也不能进入 live plugins，技能内不跟随链接", async () => {
    const app = await testApp(), live = join(app.home, "plugins"); mkdirSync(live);
    const alias = join(app.home, "alias"); symlinkSync(live, alias, "junction");
    await expect(() => packPlugin(app, { id: "linkedpack", name: "示例", out: join(alias, "linkedpack") })).rejects.toThrow(/plugins/);
    await expect(() => packPlugin(app, { id: "designpack", name: "示例", out: resolve("src/loops/uidesign/plugin") })).rejects.toThrow(/plugins/);
    await saveSkill(app, { name: "linked", description: "示例", body: "项目 A" });
    symlinkSync(live, join(app.libraryDir, "_skills/linked/link"), "junction");
    await expect(() => packPlugin(app, { id: "linkedpack", name: "示例", skills: ["linked"] })).rejects.toThrow(/符号链接/);
  });

  it("CLI 帮助说明扫描与 allow，pack 命令实际导出配置", async () => {
    const help = spawnSync(process.execPath, [resolve("src/cli.ts"), "plugin", "pack", "--help"], { encoding: "utf8", timeout: 20_000 });
    expect(help.status).toBe(0); expect(help.stdout).toContain("--allow"); expect(help.stdout).toContain("绝对路径"); expect(help.stdout).toContain("--space <id>");
    const app = await testApp();
    saveAgentSpec(app, { name: "helper", description: "示例商城", prompt: "处理项目 A。" }, "user");
    await createSpace(app, { id: "project-a", name: "项目 A" });
    await createSpace(app, { id: "learning-a", name: "学习 A", kind: "learning" });
    const output = spawnSync(process.execPath, [resolve("src/cli.ts"), "--home", app.home, "plugin", "pack", "--id", "clipack", "--name", "示例商城", "--agents", "helper", "--space", "project-a", "--space", "learning-a"], { encoding: "utf8", timeout: 20_000 });
    expect(output.status, output.stderr).toBe(0);
    expect(readFileSync(join(app.home, "plugins-out/clipack/agents/helper.md"), "utf8")).toContain("处理项目 A。");
    expect(YAML.parse(readFileSync(join(app.home, "plugins-out/clipack/plugin.yaml"), "utf8")).spaces.map((s: { id: string }) => s.id)).toEqual(["project-a", "learning-a"]);
  }, 60_000);

  it("打包 API 和选择列表只给本人，返回目录和提醒", async () => {
    expect(ROUTE_RULES["POST /api/plugins/pack"]).toBe("owner");
    expect(ROUTE_RULES["GET /api/plugins/pack"]).toBe("owner");
    const app = await testApp(), server = await startServer(app, { port: 0, quiet: true });
    try {
      await createSpace(app, { id: "project-a", name: "项目 A" });
      await createSpace(app, { id: "repo-a", name: "代码 A", kind: "repo", rootPath: app.home });
      const result = await server.inject({ method: "POST", url: "/api/plugins/pack", payload: { id: "apipack", name: "示例商城", spaces: ["project-a"] } });
      expect(result.statusCode).toBe(200); expect(result.json()).toMatchObject({ dir: join(app.home, "plugins-out/apipack"), warnings: [] });
      expect((await server.inject({ url: "/api/plugins/pack" })).json()).toHaveProperty("agents");
      expect((await server.inject({ url: "/api/plugins/pack" })).json().spaces).toEqual([{ id: "project-a", name: "项目 A" }]);
      expect(YAML.parse(readFileSync(join(app.home, "plugins-out/apipack/plugin.yaml"), "utf8")).spaces[0].id).toBe("project-a");
      expect((await server.inject({ method: "POST", url: "/api/plugins/pack", payload: { id: "badapipack", name: "示例", spaces: ["personal"] } })).statusCode).toBe(400);
      const member = await createUser(app, { name: "小王", role: "admin" });
      const token = await createApiToken(app, member.id);
      const headers = { authorization: `Bearer ${token}` };
      expect((await server.inject({ method: "POST", url: "/api/plugins/pack", headers, payload: { id: "memberpack", name: "示例" } })).statusCode).toBe(403);
      expect((await server.inject({ url: "/api/plugins/pack", headers })).statusCode).toBe(403);
      expect(existsSync(join(app.home, "plugins-out/memberpack"))).toBe(false);
    } finally { await server.close(); }
  });
});
