import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../../../src/core/config.ts";
import { declaredRole, roleFile, roleGroupOf, roleGroups, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { testApp } from "../../helpers.ts";

const role = "old-editor";
const roleDeclaration = (name = role) => ({ name, file: pathToFileURL(resolve("test/fixtures/editor.md")), group: "wiki", upkeep: true });
const roleModule = (): ModuleManifest => ({ id: "sample", label: "校对", adopts: { roles: [role] }, roles: [roleDeclaration()] });

afterEach(() => {
  setModulesForTests();
  syncModules({});
});

it("接管的角色沿用原名、组末位置和 upkeep，关闭仍能保存设置，再开恢复", () => {
  const app = testApp();
  const file = join(app.home, role + ".md");
  writeFileSync(file, "---\ndescription: 校对\ntools: [search]\n---\n核实出处。\n");
  const m = roleModule();
  m.roles![0].file = pathToFileURL(file);
  setModulesForTests([m]);
  try {
    syncModules({});
    expect(roleFile(role)).toEqual(pathToFileURL(file));
    expect(roleGroupOf(role)?.id).toBe("wiki");
    expect(roleGroupOf(role)?.roles.at(-1)).toBe(role);
    expect(upkeepRoles.has(role)).toBe(true);
    const groups = structuredClone(roleGroups);
    const upkeep = [...upkeepRoles];
    syncModules({ modules: { disabled: [m.id] } });
    expect(() => roleFile(role)).toThrow(expect.objectContaining({ status: 404, message: expect.stringContaining("sample") }));
    expect(roleGroupOf(role)).toBeUndefined();
    expect(upkeepRoles.has(role)).toBe(false);
    expect(declaredRole(role)).toBe(true);
    app.config.agents.roles[role] = "test-backend";
    saveConfig(app.config, app.home);
    expect(loadConfig(app.home).agents.roles[role]).toBe("test-backend");
    syncModules({});
    syncModules({});
    expect(roleFile(role)).toEqual(pathToFileURL(file));
    expect(roleGroups).toEqual(groups);
    expect([...upkeepRoles]).toEqual(upkeep);
  } finally { app.db.close(); }
});

it.each([false, true])("角色接管在模块关闭 %s 时也校验核心冲突、重复归属和缺少声明", disabled => {
  const config = disabled ? { modules: { disabled: ["sample", "second"] } } : {};
  const core = { ...roleModule(), adopts: { roles: ["tutor"] }, roles: [roleDeclaration("tutor")] };
  setModulesForTests([core]);
  expect(() => syncModules(config)).toThrow(/sample.*tutor/);
  const m = roleModule();
  setModulesForTests([m, { ...m, id: "second" }]);
  expect(() => syncModules(config)).toThrow(/second.*sample.*old-editor/);
  setModulesForTests([{ ...m, roles: [] }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-editor/);
  setModulesForTests([{ ...m, adopts: undefined }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-editor/);
});

// 私有核心清单只在原生子进程的内存副本里暴露，生产文件和清单保持原样。
function nativeCatalog(file: string, exports: string, body: string) {
  const url = pathToFileURL(resolve(file));
  const source = readFileSync(url, "utf8")
    .replace(/from "(\.\.?\/[^\"]+)"/g, (_, relative: string) => `from ${JSON.stringify(new URL(relative, url).href)}`)
    .replaceAll("import.meta.url", JSON.stringify(url.href)) + `\nexport { ${exports} };\n`;
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
  const script = `
    import assert from "node:assert/strict";
    const catalog = await import(${JSON.stringify("data:text/javascript;base64," + Buffer.from(code).toString("base64"))});
    const { setModulesForTests, syncModules } = await import(${JSON.stringify(pathToFileURL(resolve("src/kernel/modules/host.ts")).href)});
    ${body}
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  expect(result.status, result.error?.message ?? result.stderr + result.stdout).toBe(0);
}

it("旧角色临时加入核心清单时拒绝接管，移除后由模块登记", () => {
  nativeCatalog("src/kernel/agent/role-catalog.ts", "coreNames", `
    const name = "old-editor";
    const file = new URL("file:///editor.md");
    setModulesForTests([{ id: "sample", label: "校对", adopts: { roles: [name] }, roles: [{ name, file, group: "wiki", upkeep: true }] }]);
    catalog.coreNames.push(name);
    assert.throws(() => syncModules({}), /sample.*old-editor/);
    catalog.coreNames.pop();
    syncModules({});
    assert.equal(catalog.roleFile(name), file);
    assert.equal(catalog.roleGroupOf(name).roles.at(-1), name);
    assert.equal(catalog.upkeepRoles.has(name), true);
  `);
});
