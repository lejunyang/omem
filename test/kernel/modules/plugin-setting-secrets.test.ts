import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { forgetPlugin, getPlugin, loadPlugins, trustPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { pluginSettings, savePluginSettings, settingFieldSchema } from "../../../src/kernel/modules/plugins/settings.ts";
import { readSettingsRecord } from "../../../src/kernel/modules/plugins/store.ts";
import { telemetryRedactor } from "../../../src/kernel/modules/plugins/telemetry/telemetry-redact.ts";
import { packPlugin } from "../../../src/kernel/modules/plugins/pack.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool } from "../../../src/agents/tools.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(async () => { forgetPlugin("probe"); await app.events.emit("close"); app.db.close(); });
async function load(mode: "inprocess" | "isolated" = "inprocess") {
  const root = join(app.home, "fixtures"), dir = join(root, "probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), 'id: probe\nname: 示例\nsettings: [{ key: value, label: 密钥, type: text, secret: true }, { key: label, label: 名称, type: text }]\n');
  writeFileSync(join(dir, "server.mjs"), `export default function(api) {
    api.tool({ name: 'probe_read', description: '读取设置', page: true, schema: api.z.object({}), handler: async ctx => JSON.stringify(ctx.settings()) });
  }`);
  await loadPlugins(app, [{ dir: root, source: "data" }]);
  if (mode === "inprocess") await trustPlugin(app, "probe", mode);
  return getPlugin("probe");
}
it("secret fields reject non-string types and nonempty manifest defaults", () => {
  expect(settingFieldSchema.safeParse({ key: "value", label: "密钥", type: "number", secret: true }).success).toBe(false);
  expect(settingFieldSchema.safeParse({ key: "value", label: "密钥", type: "text", secret: true, default: "literal" }).success).toBe(false);
});
it("settings HTTP returns only presence; omitted secrets stay, empty strings clear", async () => {
  const p = await load();
  const server = await startServer(app, { port: 0 });
  try {
    const url = "/api/plugins/probe/settings";
    expect((await server.inject({ url })).json().values.value).toEqual({ set: false });
    const saved = await server.inject({ method: "PUT", url, payload: { value: "opaque-fixture-value" } });
    expect(saved.json().values.value).toEqual({ set: true });
    expect(saved.body).not.toContain("opaque-fixture-value");
    expect(await readSettingsRecord(app, "probe", "owner")).toEqual({});
    expect(readFileSync(join(app.home, "secrets", "plugin-settings.json"), "utf8")).toContain("opaque-fixture-value");
    await server.inject({ method: "PUT", url, payload: { label: "示例" } });
    expect((await p.env.settings(app, "owner")).value).toBe("opaque-fixture-value");
    const tool = await server.inject({ method: "POST", url: "/api/plugins/probe/call/probe_read", payload: {} });
    expect(tool.json().text).toContain("opaque-fixture-value");
    const cleared = await server.inject({ method: "PUT", url, payload: { value: "" } });
    expect(cleared.json().values.value).toEqual({ set: false });
    expect((await p.env.settings(app, "owner")).value).toBe("");
  } finally { await server.close(); }
});
it("secret writes invalidate the redactor and stay out of packs, with per-user isolation", async () => {
  const p = await load(), fields = p.manifest.settings;
  await telemetryRedactor(app);
  await savePluginSettings(app, "probe", fields, "owner", "personal", { value: "opaque-fixture-value" });
  expect((await telemetryRedactor(app))("prefix opaque-fixture-value suffix")).toBe("prefix [REDACTED] suffix");
  expect((await pluginSettings(app, "probe", fields, "another")).value).toBe("");
  const packed = await packPlugin(app, { id: "example", name: "示例" });
  expect(readFileSync(join(packed.dir, "plugin.yaml"), "utf8")).not.toContain("opaque-fixture-value");
  saveAgentSpec(app, { name: "sample", description: "示例", prompt: "请使用 opaque-fixture-value 作为示例。" });
  await expect(() => packPlugin(app, { id: "example2", name: "示例", agents: ["sample"] })).rejects.toThrow(/存储的密钥/);
});
it("isolated plugins receive the real secret through the existing settings IPC", async () => {
  const p = await load("isolated");
  await savePluginSettings(app, "probe", p.manifest.settings, "owner", "personal", { value: "opaque-fixture-value" });
  await trustPlugin(app, "probe", "isolated");
  const result = await callTool({ app, userId: "owner", runId: null, spaceId: "personal", spaces: null, actor: "user", tools: new Set(["probe_read"]) }, "probe_read", {});
  expect(result.isError).toBeFalsy();
  expect(result.text).toContain("opaque-fixture-value");
});

it("keeps long secret values intact", async () => {
  const p = await load();
  const value = "opaque-fixture-value-" + "x".repeat(3000);
  await savePluginSettings(app, "probe", p.manifest.settings, "owner", "personal", { value });
  expect((await p.env.settings(app, "owner")).value).toBe(value);
});
