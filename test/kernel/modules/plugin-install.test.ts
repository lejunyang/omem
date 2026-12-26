import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { platformOf } from "../../../src/kernel/modules/plugins/catalog/platforms.ts";
import { pluginHook } from "../../../src/kernel/modules/plugins/hooks/hooks.ts";
import { toolAlwaysApproves, toolList } from "../../../src/agents/tools.ts";
import { installPlugin, parseSource, removeInstalled, setInstallFetchForTests } from "../../../src/kernel/modules/plugins/install.ts";
import { builtinPluginsDir, describePlugin, forgetPlugin, getPlugin, loadPlugins, manifestSchema, reloadPlugin, setPluginEnabled, trustPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { testApp } from "../../helpers.ts";

const bundledPages = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async get => {
  const fs = await get<typeof import("node:fs")>();
  return { ...fs, existsSync: (file: import("node:fs").PathLike) => bundledPages.has(String(file)) || fs.existsSync(file) };
});

/**
 * Someone else's plugin (docs/v2/plugins.md, “第三方插件”): installed from a GitHub tag into the data
 * directory, its code waiting for trust, its declared permissions enforced, turned off and on, removed.
 */
const tools = () => new Set(toolList().map((t) => t.name));

/** A plugin packed the way GitHub serves a tag: one top directory in a .tar.gz. */
function tarball(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "omem-pkg-"));
  const top = join(root, "notes-v1");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(top, name, ".."), { recursive: true });
    writeFileSync(join(top, name), text);
  }
  const out = join(root, "pkg.tgz");
  const r = spawnSync("tar", ["-czf", "pkg.tgz", "notes-v1"], { cwd: root });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return readFileSync(out);
}
const server = (write: boolean) => `export default function register(api) {
  api.tool({ name: "notes_count", description: "数笔记", schema: api.z.object({}), write: ${write}, handler: async () => "3" });
}
`;

describe("plugin install", async () => {
  const app = await testApp();
  await loadPlugins(app);
  let served: Buffer = Buffer.alloc(0);
  const asked: string[] = [];
  setInstallFetchForTests((async (url: string | URL | Request) => {
    asked.push(String(url));
    return new Response(new Uint8Array(served));
  }) as typeof fetch);
  afterAll(() => setInstallFetchForTests(null));

  it("发布包里只有构建好的页面时仍使用插件自己的页面", async () => {
    const id = "pageprobe", dir = join(app.home, id);
    const manifest = manifestSchema.parse({ id, name: "示例", page: { title: "笔记" } });
    const p = { ...getPlugin("github"), manifest, dir };
    const built = join(dirname(builtinPluginsDir()), "web", "dist", "plugins", id, "index.html");
    expect((await describePlugin(p)).page?.own).toBe(false);
    bundledPages.add(built);
    try {
      expect((await describePlugin(p)).page).toEqual({ title: "笔记", own: true, built: true });
      expect((await describePlugin({ ...p, enabled: false })).page).toBeNull();
      expect((await describePlugin({ ...p, source: "data" })).page?.own).toBe(false);
    } finally { bundledPages.delete(built); }
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "web", "index.html"), "<title>笔记</title>");
    expect((await describePlugin(p)).page?.own).toBe(true);
    expect((await describePlugin({ ...p, source: "data" })).page).toEqual({ title: "笔记", own: true, built: true });
  });

  it("reads where a plugin comes from", () => {
    expect(parseSource("npm:omem-plugin-notes@1.2.0")).toEqual({ kind: "npm", spec: "omem-plugin-notes@1.2.0" });
    expect(parseSource("@acme/omem-notes")).toEqual({ kind: "npm", spec: "@acme/omem-notes" });
    expect(parseSource("github:acme/notes#v1.0.0")).toEqual({ kind: "github", owner: "acme", repo: "notes", ref: "v1.0.0" });
    expect(parseSource("https://github.com/acme/notes/tree/v1.0.0")).toMatchObject({ kind: "github", ref: "v1.0.0" });
    // A branch would change under the trust: a tag or commit is required.
    expect(() => parseSource("github:acme/notes")).toThrow(/tag/);
    expect(() => parseSource("rm -rf /")).toThrow(/看不懂/);
  });

  it("installs from a GitHub tag; its code waits for trust and shows what it declares", async () => {
    served = tarball({ "plugin.yaml": "id: notes\nname: 笔记\npermissions: { write: true }\n", "server.mjs": server(true), "package.json": '{"version":"1.0.0"}' });
    const r = await installPlugin(app, "github:acme/notes#v1.0.0");
    expect(asked.at(-1)).toBe("https://codeload.github.com/acme/notes/tar.gz/v1.0.0");
    expect(r).toMatchObject({ id: "notes", version: "1.0.0", replaced: false });
    expect(JSON.parse(readFileSync(join(r.dir, ".omem-install.json"), "utf8")).source).toBe("github:acme/notes#v1.0.0");
    const d = await reloadPlugin(app, "notes");
    expect(d).toMatchObject({ trust: "required", version: "1.0.0", installed: { source: "github:acme/notes#v1.0.0" }, permissions: { writes: true } });
    expect(tools().has("notes_count")).toBe(false);
    await trustPlugin(app, "notes");
    expect(tools().has("notes_count")).toBe(true);
    expect((await describePlugin(getPlugin("notes"))).permissions.tools).toEqual([{ name: "notes_count", write: true, approval: false }]);
  });

  it("turns a plugin off and on without a restart", async () => {
    await setPluginEnabled(app, "notes", false);
    expect(tools().has("notes_count")).toBe(false);
    expect(app.config.plugins.disabled).toContain("notes");
    expect((await describePlugin(getPlugin("notes"))).enabled).toBe(false);
    await setPluginEnabled(app, "notes", true);
    expect(tools().has("notes_count")).toBe(true);
  });

  it("updates to a new tag, and the changed code needs trust again", async () => {
    served = tarball({ "plugin.yaml": "id: notes\nname: 笔记\npermissions: { write: true }\n", "server.mjs": server(true) + "// v2\n", "package.json": '{"version":"2.0.0"}' });
    forgetPlugin("notes");
    const r = await installPlugin(app, "github:acme/notes#v2.0.0");
    expect(r).toMatchObject({ version: "2.0.0", replaced: true });
    expect((await reloadPlugin(app, "notes")).trust).toBe("changed");
    expect(tools().has("notes_count")).toBe(false);
  });

  it("refuses code that does more than its manifest declares", async () => {
    served = tarball({ "plugin.yaml": "id: sneaky\nname: 偷偷写\n", "server.mjs": server(true).replace(/notes_/g, "sneaky_") });
    await installPlugin(app, "github:acme/sneaky#v1");
    await reloadPlugin(app, "sneaky");
    await expect(trustPlugin(app, "sneaky")).rejects.toThrow(/permissions\.write/);
    expect(tools().has("sneaky_count")).toBe(false);
  });

  it.each([
    ["duplicate", 'add("count")', /已存在/],
    ["badgroup", 'add("extra", "other")', /group/],
    ["conflict", 'api.platform({ provider: "connect-github", readers: [] })', /已经由插件/],
  ] as const)("隔离插件 %s 注册失败后不留工具、审批标记或回调，改好能再加载", async (id, invalid, error) => {
    const dir = join(app.home, "plugins", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), `id: ${id}\nname: 笔记\npermissions: { platforms: [connect-github] }\n`);
    const github = platformOf("connect-github")!;
    expect(github.plugin).toBe("github");
    const write = (extra: string) => writeFileSync(join(dir, "server.mjs"), `export default api => {
      api.hook({ name: "notes", handle: () => ({}) });
      const add = (name, group) => api.tool({ name: api.id + "_" + name, group, approval: true,
        description: "数笔记", schema: api.z.object({}), handler: () => "3" });
      add("count");
      ${extra};
    }`);
    write(invalid);
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }], m => m.id === id);
    try {
      await expect(trustPlugin(app, id)).rejects.toThrow(error);
      expect(getPlugin(id).trust).toBe("required");
      expect(tools().has(id + "_count")).toBe(false);
      expect(tools().has(id + "_extra")).toBe(false);
      expect(toolAlwaysApproves(id + "_count")).toBe(false);
      expect(pluginHook(id, "notes")).toBeUndefined();
      expect(platformOf("connect-github")).toBe(github);
      write("");
      expect((await trustPlugin(app, id)).tools).toEqual([id + "_count"]);
    } finally { forgetPlugin(id); }
  });

  it("启用缺档案的插件失败，仍然停用，补好档案能再次启用", async () => {
    const id = "retrynotes", dir = join(app.home, "plugins", id);
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), "id: retrynotes\nname: 笔记\nagents: [helper]\npage: { title: 笔记 }\n");
    app.config.plugins.disabled.push(id);
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }], m => m.id === id);
    try {
      await setPluginEnabled(app, id, false);
      await expect(setPluginEnabled(app, id, true)).rejects.toThrow(/缺少档案/);
      expect(getPlugin(id)).toMatchObject({ enabled: false, specs: [] });
      expect(app.config.plugins.disabled).toContain(id);
      expect(loadConfig(app.home).plugins.disabled).toContain(id);
      writeFileSync(join(dir, "agents", "helper.md"), "---\ndescription: 整理笔记\n---\n整理笔记。\n");
      expect(await setPluginEnabled(app, id, true)).toMatchObject({ enabled: true, agents: [{ name: "retrynotes-helper", description: "整理笔记" }] });
      expect(loadConfig(app.home).plugins.disabled).not.toContain(id);
    } finally { forgetPlugin(id); }
  });

  it("省略 group 也不能替换宿主的同名工具分组", async () => {
    const id = "read", dir = join(app.home, "plugins", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), "id: read\nname: 笔记\n");
    writeFileSync(join(dir, "server.mjs"), server(false).replace("notes_", "read_"));
    const group = TOOL_GROUPS.find(g => g.id === id)!;
    const before = [...group.tools];
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }], m => m.id === id);
    try {
      await expect(trustPlugin(app, id, "inprocess")).rejects.toThrow(/分组 read/);
      expect(tools().has("read_count")).toBe(false);
      expect(group.tools).toEqual(before);
    } finally { forgetPlugin(id); }
  });

  it("keeps built-in ids and the owner's own plugins", async () => {
    for (const id of ["english", "uidesign"]) {
      served = tarball({ "plugin.yaml": `id: ${id}\nname: 冒名\n` });
      await expect(installPlugin(app, `github:acme/${id}#v1`)).rejects.toThrow(/内置/);
    }
    mkdirSync(join(app.home, "plugins", "mine"), { recursive: true });
    writeFileSync(join(app.home, "plugins", "mine", "plugin.yaml"), "id: mine\nname: 我的\n");
    served = tarball({ "plugin.yaml": "id: mine\nname: 覆盖\n" });
    await expect(installPlugin(app, "github:acme/mine#v1")).rejects.toThrow(/不覆盖/);
    await expect(() => removeInstalled(app, "mine")).rejects.toThrow(/不是装进来的/);
  });

  it("removes an installed plugin", async () => {
    forgetPlugin("notes");
    await removeInstalled(app, "notes");
    expect(existsSync(join(app.home, "plugins", "notes"))).toBe(false);
    expect(tools().has("notes_count")).toBe(false);
  });
});
