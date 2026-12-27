import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../../../src/core/config.ts";
import type { App } from "../../../src/core/app.ts";
import { acceptCredentialDeclarations, setTrust, setTrustPermanent, trustPermanent, trustState } from "../../../src/kernel/modules/plugins/trust.ts";
import { forgetPlugin, getPlugin, loadPlugins, setPluginEnabled, trustPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { testApp } from "../../helpers.ts";

let app: App, dir: string;
beforeEach(async () => {
  app = await testApp();
  dir = mkdtempSync(join(tmpdir(), "omem-trust-"));
  writeFileSync(join(dir, "server.mjs"), "export default () => {};\n");
});
afterEach(() => {
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

it("永久信任：代码和凭据声明改了也照常信任，再次信任不丢；关掉后回到按代码确认", () => {
  setTrust(app, "demo", dir, "inprocess");
  expect(trustState(app, "demo", dir)).toBe("trusted");
  writeFileSync(join(dir, "server.mjs"), "export default () => 1;\n");
  expect(trustState(app, "demo", dir)).toBe("changed");

  setTrustPermanent(app, "demo", true);
  expect(trustPermanent(app, "demo")).toBe(true);
  expect(trustState(app, "demo", dir)).toBe("trusted");
  expect(acceptCredentialDeclarations(app, "demo", [{ id: "a" }])).toBe(true);
  expect(acceptCredentialDeclarations(app, "demo", [{ id: "b" }])).toBe(true);
  // Trusting again (say, to switch how it runs) keeps the choice.
  setTrust(app, "demo", dir, "isolated");
  expect(trustPermanent(app, "demo")).toBe(true);

  setTrustPermanent(app, "demo", false);
  writeFileSync(join(dir, "server.mjs"), "export default () => 2;\n");
  expect(trustState(app, "demo", dir)).toBe("changed");
  // Trusting again recorded no declarations: the next ones are taken, a change after that is not.
  expect(acceptCredentialDeclarations(app, "demo", [{ id: "c" }])).toBe(true);
  expect(acceptCredentialDeclarations(app, "demo", [{ id: "d" }])).toBe(false);
});

it("永久信任的链接插件只认信任时的目录", () => {
  const other = join(dir, "copy");
  mkdirSync(other);
  writeFileSync(join(other, "server.mjs"), "export default () => {};\n");
  setTrust(app, "linked", dir, "inprocess", true, undefined, false, [], undefined, true, true);
  writeFileSync(join(dir, "server.mjs"), "export default () => 3;\n");
  expect(trustState(app, "linked", dir, true, undefined, false, [], undefined, true)).toBe("trusted");
  expect(trustState(app, "linked", other, true, undefined, false, [], undefined, true)).toBe("changed");
});

it.each([false, true])("重新启用前核对本地代码改动，永久信任 = %s", async permanent => {
  const id = "notesdemo", root = join(app.home, "plugins"), data = join(root, id);
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "plugin.yaml"), "id: notesdemo\nname: 笔记\n");
  const code = (name: string) => writeFileSync(join(data, "server.mjs"), `export default api => {
    api.tool({ name: "notesdemo_${name}", description: "数笔记", schema: api.z.object({}), handler: () => "3" });
  }`);
  code("first");
  await loadPlugins(app, [{ dir: root, source: "data" }]);
  try {
    expect((await trustPlugin(app, id, "isolated", permanent)).tools).toEqual(["notesdemo_first"]);
    await setPluginEnabled(app, id, false);
    code("next");
    const next = await setPluginEnabled(app, id, true);
    expect(next.trust).toBe(permanent ? "trusted" : "changed");
    expect(next.tools).toEqual(permanent ? ["notesdemo_next"] : []);
    if (!permanent) {
      expect((await trustPlugin(app, id)).tools).toEqual(["notesdemo_next"]);
      code("latest");
      const { restartPlugin } = await import("../../../src/kernel/modules/plugins/services/restart.ts");
      expect(await restartPlugin(app, id)).toBe(false);
      expect(getPlugin(id)).toMatchObject({ trust: "changed", tools: [] });
    }
  } finally { forgetPlugin(id); }
});

it("设置文件不可写或归还设备失败时，停止操作可重试，插件和设备仍启用", async () => {
  const { deviceProviders } = await import("../../../src/kernel/modules/plugins/hooks/process-hooks.ts");
  const id = "devicekit", root = join(app.home, "plugins"), data = join(root, id);
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "plugin.yaml"), "id: devicekit\nname: 设备\npermissions: { deviceProvider: true }\n");
  writeFileSync(join(data, "server.mjs"), `export default api => {
    api.deviceProvider({ id: "demo", label: "测试机", list: async () => [], acquire: async () => ({}), release: async () => {} });
  }`);
  await loadPlugins(app, [{ dir: root, source: "data" }]);
  try {
    await trustPlugin(app, id, "inprocess");
    const entry = deviceProviders.get("devicekit:demo")!;
    let attempts = 0;
    entry.closeSessions = async () => { if (++attempts === 1) throw new Error("设备尚未归还"); };
    const path = join(app.home, "config.json");
    rmSync(path, { force: true });
    mkdirSync(path);
    await expect(setPluginEnabled(app, id, false)).rejects.toThrow();
    expect(attempts).toBe(0);
    expect(app.config.plugins.disabled).not.toContain(id);
    expect(entry).not.toHaveProperty("stopping");
    rmSync(path, { recursive: true });
    await expect(setPluginEnabled(app, id, false)).rejects.toThrow("设备尚未归还");
    expect(app.config.plugins.disabled).not.toContain(id);
    expect(entry).not.toHaveProperty("stopping");
    expect(deviceProviders.get("devicekit:demo")).toBe(entry);
    let release!: () => void;
    const stopping = new Promise<void>(started => {
      entry.closeSessions = () => new Promise<void>(resume => {
        attempts++;
        release = resume;
        started();
      });
    });
    const off = setPluginEnabled(app, id, false);
    await stopping;
    try { await expect(setPluginEnabled(app, id, true)).rejects.toMatchObject({ status: 409 }); }
    finally { release(); }
    expect(await off).toMatchObject({ enabled: false });
    expect(app.config.plugins.disabled).toContain(id);
    expect(loadConfig(app.home).plugins.disabled).toContain(id);
    expect(attempts).toBe(2);
    expect(deviceProviders.has("devicekit:demo")).toBe(false);
  } finally { forgetPlugin(id); }
});
