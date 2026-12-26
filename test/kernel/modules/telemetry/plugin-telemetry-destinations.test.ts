import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { all } from "../../../../src/core/db.ts";
import * as config from "../../../../src/core/config.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { forgetPlugin, getPlugin, loadPlugins, manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { describeTelemetry } from "../../../../src/kernel/modules/plugins/telemetry/telemetry.ts";
import { telemetryGrant } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-schema.ts";
import { trustState, setTrust } from "../../../../src/kernel/modules/plugins/trust.ts";
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  const root = join(app.home, "plugins"), dir = join(root, "destination");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), `id: destination
name: 示例
settings: [{ key: url, label: 地址, type: text }, { key: other, label: 其他, type: text }]
permissions:
  telemetry: { events: [run, content], level: content, content: [session], sendsTo: ["setting:url", "https://static.example.org"] }
`);
  await loadPlugins(app, [{ dir: root, source: "data" }]);
});
afterEach(async () => { forgetPlugin("destination"); await app.events.emit("close"); app.db.close(); });
it("resolves this plugin's owner setting, marks unset, and keeps the declaration for trust comparisons", async () => {
  const p = getPlugin("destination");
  expect((await describeTelemetry(app, p.manifest))?.declared).toMatchObject({ sendsTo: ["还没填地址", "https://static.example.org"], sendsToDeclared: ["setting:url", "https://static.example.org"] });
  setTrust(app, "destination", p.dir, "inprocess", true, undefined, false, [], undefined, false, false, p.manifest.permissions.telemetry);
  await p.env.saveSettings!(app, "owner", { url: "https://collector.example.org" });
  await p.env.saveSettings!(app, "member", { url: "https://member.example.org" });
  expect((await describeTelemetry(app, p.manifest))?.declared.sendsTo[0]).toBe("https://collector.example.org");
  expect(trustState(app, "destination", p.dir, true, undefined, false, [], undefined, false, p.manifest.permissions.telemetry)).toBe("trusted");
  expect(p.manifest.permissions.telemetry?.sendsTo[0]).toBe("setting:url");
});
it.each(["metrics", "meta", "content"] as const)("audits destination changes at %s and revokes enabled content grants only", async level => {
  const p = getPlugin("destination");
  app.config.plugins.telemetry.destination = telemetryGrant.parse({ enabled: true, level, content: level === "content" ? ["session"] : [] });
  await p.env.saveSettings!(app, "owner", { url: "https://collector.example.org" });
  expect(app.config.plugins.telemetry.destination.enabled).toBe(level !== "content");
  const rows = await all<{ detail: string }>(app.db, "select detail from audit_events where action = 'plugins.telemetry.destination'");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].detail)).toMatchObject({ before: ["还没填地址", "https://static.example.org"], after: ["https://collector.example.org", "https://static.example.org"], disabled: level === "content" });
  await p.env.saveSettings!(app, "owner", { url: "https://collector.example.org", other: "changed" });
  expect(await all(app.db, "select id from audit_events where action = 'plugins.telemetry.destination'")).toHaveLength(1);
  expect(await all(app.db, "select id from notifications where title like '%上报授权已关闭%'")).toHaveLength(level === "content" ? 1 : 0);
});
it("HTTP content confirmation uses the resolved address and settings PUT revokes authorization", async () => {
  const server = await startServer(app, { port: 0 });
  try {
    await server.inject({ method: "PUT", url: "/api/plugins/destination/settings", payload: { url: "https://collector.example.org" } });
    const grant = { enabled: true, level: "content", content: ["session"] };
    const refused = await server.inject({ method: "PUT", url: "/api/plugins/destination/telemetry", payload: grant });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain("https://collector.example.org");
    expect(refused.body).not.toContain("setting:url");
    const before = structuredClone(app.config.plugins);
    const saving = vi.spyOn(config, "saveConfigSections").mockRejectedValue(new HttpError(409, "设置文件已改动"));
    try {
      const icon = await server.inject({ method: "PUT", url: "/api/plugins/destination/icon", payload: { icon: "book" } });
      const failed = await server.inject({ method: "PUT", url: "/api/plugins/destination/telemetry", payload: { ...grant, confirmContent: true } });
      expect([icon.statusCode, failed.statusCode]).toEqual([409, 409]);
      expect(app.config.plugins).toEqual(before);
    } finally { saving.mockRestore(); }
    expect((await server.inject({ method: "PUT", url: "/api/plugins/destination/telemetry", payload: { ...grant, confirmContent: true } })).statusCode).toBe(200);
    await server.inject({ method: "PUT", url: "/api/plugins/destination/settings", payload: { url: "" } });
    expect(app.config.plugins.telemetry.destination.enabled).toBe(false);
  } finally { await server.close(); }
});

it("内容授权没能撤回时保留原地址，重试成功后重启也不会向新地址发送内容", async () => {
  const p = getPlugin("destination");
  const set = (url: string) => p.env.saveSettings!(app, "owner", { url });
  const old = "https://before.example.org", next = "https://after.example.org";
  await set(old);
  app.config.plugins.telemetry.destination = telemetryGrant.parse({ enabled: true, level: "content", content: ["session"] });
  await config.saveConfig(app.config, app.home);
  const fail = vi.spyOn(config, "saveConfig").mockRejectedValueOnce(new HttpError(409, "设置文件已改动"));
  try { await expect(set(next)).rejects.toMatchObject({ status: 409 }); }
  finally { fail.mockRestore(); }
  expect((await p.env.settings(app, "owner")).url).toBe(old);
  expect((await set(next)).url).toBe(next);
  expect(config.loadConfig(app.home).plugins.telemetry.destination.enabled).toBe(false);
  expect(await all(app.db, "select id from notifications where title like '%上报授权已关闭%'")).toHaveLength(1);
});

it("setting destinations reject missing, numeric and secret fields", () => {
  for (const settings of [[], [{ key: "url", label: "地址", type: "number" }], [{ key: "url", label: "密钥", type: "text", secret: true }]])
    expect(manifestSchema.safeParse({ id: "sample", name: "示例", settings, permissions: { telemetry: { events: ["run"], sendsTo: ["setting:url"] } } }).success).toBe(false);
});
