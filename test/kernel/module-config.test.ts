import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { configSchema, loadConfig, saveConfig } from "../../src/core/config.ts";
import { moduleConfig } from "../../src/kernel/modules/config.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { startServer } from "../../src/server/http.ts";
import { testApp } from "../helpers.ts";

const homes: string[] = [];
const homeWith = (config: object) => {
  const home = mkdtempSync(join(tmpdir(), "omem-module-config-"));
  homes.push(home);
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  return home;
};
const saved = (home: string) => JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
const schema = z.object({ active: z.boolean().default(true), count: z.number().default(3) });

afterEach(() => {
  syncModules({});
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

it("模块配置按自己的 schema 补缺省值，核心 schema 仍只声明核心键", () => {
  const config = configSchema.parse({});
  expect(moduleConfig({ config }, "samplemodule", schema)).toEqual({ active: true, count: 3 });
  expect(configSchema.shape).not.toHaveProperty("samplemodule");
  expect(config).not.toHaveProperty("samplemodule");
  Object.assign(config, { samplemodule: { active: false } });
  expect(moduleConfig({ config }, "samplemodule", schema)).toEqual({ active: false, count: 3 });
  Object.assign(config, { samplemodule: { count: "wrong" } });
  expect(() => moduleConfig({ config }, "samplemodule", schema)).toThrow();
});

it("读取配置保留模块顶层键和原值，保存其他设置时仍在", () => {
  const value = { active: false, count: 8, extra: { future: true } };
  const home = homeWith({ samplemodule: value });
  const config = loadConfig(home);
  expect(config).toHaveProperty("samplemodule", value);
  expect(moduleConfig({ config }, "samplemodule", schema)).toEqual({ active: false, count: 8 });
  config.language = "en";
  saveConfig(config, home);
  expect(saved(home).samplemodule).toEqual(value);
  expect(loadConfig(home)).toHaveProperty("samplemodule", value);
});

it("三方合并保留另一方改过的模块键，并更新保存对象", () => {
  const home = homeWith({ samplemodule: { active: true, count: 3 } });
  const config = loadConfig(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ samplemodule: { active: false, count: 9 }, futuremodule: { setting: 1 } }));
  config.language = "en";
  saveConfig(config, home);
  expect(saved(home)).toMatchObject({ language: "en", samplemodule: { active: false, count: 9 }, futuremodule: { setting: 1 } });
  expect(config).toHaveProperty("samplemodule", { active: false, count: 9 });
  expect(config).toHaveProperty("futuremodule", { setting: 1 });
});

it("PUT 保存其他设置时保留设计模块的键，以及文件里其他进程的改动", async () => {
  const value = { lintOnFinish: false, compareOnMigrated: false };
  const home = homeWith({ uidesign: value });
  const app = testApp(home);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const file = saved(home);
    file.uidesign.compareOnMigrated = true;
    writeFileSync(join(home, "config.json"), JSON.stringify(file));
    const response = await server.inject({ method: "PUT", url: "/api/settings", payload: { language: "en" } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().config.uidesign).toEqual({ ...value, compareOnMigrated: true });
    expect(saved(home).uidesign).toEqual({ ...value, compareOnMigrated: true });
    expect(app.config).toHaveProperty("uidesign", { ...value, compareOnMigrated: true });
  } finally { await server.close(); app.db.close(); }
});
