import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { all, run } from "../src/core/db.ts";
import { loadConfig, saveConfig } from "../src/core/config.ts";
import { mergeLibrary } from "../src/core/pull.ts";
import { findPlugin, manifestSchema, readPluginManifests } from "../src/plugins/registry.ts";
import { startServer } from "../src/server/http.ts";
import { savePeers } from "../src/core/peers.ts";
import { App } from "../src/core/app.ts";
import { createApiToken, createUser } from "../src/core/users.ts";
import { registerProcessHooks } from "../src/plugins/process-hooks.ts";
import { emitTelemetry, flushTelemetry } from "../src/plugins/telemetry.ts";
import type { TelemetryEventV1 } from "../packages/plugin-sdk/server.ts";
import { readSettingsRecord, writeSettingsRecord } from "../src/plugins/store.ts";
import { telemetryGrant } from "../src/plugins/telemetry-schema.ts";

let local: ReturnType<typeof testApp>, remote: ReturnType<typeof testApp>;
const oldUrl = "https://old.example.org", newUrl = "https://new.example.org";

function settings(app: ReturnType<typeof testApp>, values: Record<string, unknown>, userId = "owner", at = "2026-12-01") {
  writeSettingsRecord(app, "pullsample", userId, "personal", values);
  run(app.db, "update plugin_records set updated_at = ? where id = ?", at, `pullsample:${userId}:_settings:values`);
}
const audits = () => all<{ detail: string }>(local.db, "select detail from audit_events where action = 'plugins.telemetry.destination' and target = 'pullsample'");
const notices = () => all(local.db, "select id from notifications where title = '示例上报 的上报授权已关闭'");

beforeEach(() => {
  local = testApp();
  remote = testApp();
  const root = join(local.home, "plugins"), dir = join(root, "pullsample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), `id: pullsample
name: 示例上报
space: { id: seeded, name: 不应播种, kind: topic }
settings: [{ key: url, label: 地址, type: text }, { key: other, label: 其他, type: text }]
permissions:
  telemetry: { events: [run, content], level: content, content: [session], sendsTo: ["setting:url", "https://static.example.org"] }
`);
  writeFileSync(join(dir, "server.ts"), 'throw new Error("fixture plugin code must not run");');
  settings(local, { url: oldUrl });
  local.config.plugins.telemetry.pullsample = telemetryGrant.parse({ enabled: true, level: "content", content: ["session"] });
  saveConfig(local.config, local.home);
});
afterEach(() => {
  for (const app of [local, remote]) {
    app.events.emit("close");
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it.each(["metrics", "meta", "content"] as const)("audits a pulled address at %s and persists content revocation only", level => {
  local.config.plugins.telemetry.pullsample = telemetryGrant.parse({ enabled: true, level, content: level === "content" ? ["session"] : [] });
  saveConfig(local.config, local.home);
  settings(remote, { url: newUrl }, "owner", "2026-12-02");
  mergeLibrary(local, remote.home);
  expect(readSettingsRecord(local, "pullsample", "owner").url).toBe(newUrl);
  expect(findPlugin("pullsample")).toBeNull();
  expect(all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(level !== "content");
  expect(loadConfig(local.home).plugins.telemetry.pullsample.enabled).toBe(level !== "content");
  expect(audits()).toHaveLength(1);
  expect(JSON.parse(audits()[0].detail)).toEqual({ before: [oldUrl, "https://static.example.org"], after: [newUrl, "https://static.example.org"], disabled: level === "content" });
  expect(notices()).toHaveLength(level === "content" ? 1 : 0);
  mergeLibrary(local, remote.home);
  expect(audits()).toHaveLength(1);
  expect(notices()).toHaveLength(level === "content" ? 1 : 0);
});

it("revokes content when a pulled setting clears the address", () => {
  settings(remote, { url: "" }, "owner", "2026-12-02");
  mergeLibrary(local, remote.home);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(JSON.parse(audits()[0].detail).after).toEqual(["还没填地址", "https://static.example.org"]);
  expect(notices()).toHaveLength(1);
});

it("keeps authorization when only another setting changes or the remote setting is older", () => {
  settings(remote, { url: oldUrl, other: "changed" }, "owner", "2026-12-02");
  mergeLibrary(local, remote.home);
  expect(readSettingsRecord(local, "pullsample", "owner").other).toBe("changed");
  settings(remote, { url: newUrl }, "owner", "2026-12-01");
  mergeLibrary(local, remote.home);
  expect(readSettingsRecord(local, "pullsample", "owner").url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(audits()).toHaveLength(0);
  expect(notices()).toHaveLength(0);
});

it("does not treat pulled member settings as the owner's destination", () => {
  settings(remote, { url: newUrl }, "member", "2026-12-02");
  mergeLibrary(local, remote.home);
  expect(readSettingsRecord(local, "pullsample", "member").url).toBe(newUrl);
  expect(readSettingsRecord(local, "pullsample", "owner").url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(audits()).toHaveLength(0);
  expect(notices()).toHaveLength(0);
});

it("does not audit, notify or revoke content for a dry run", () => {
  settings(remote, { url: newUrl }, "owner", "2026-12-02");
  mergeLibrary(local, remote.home, { dryRun: true });
  expect(readSettingsRecord(local, "pullsample", "owner").url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(audits()).toHaveLength(0);
  expect(notices()).toHaveLength(0);
});

it("does not audit, notify or revoke content when the merge transaction rolls back", () => {
  settings(remote, { url: newUrl }, "owner", "2026-12-02");
  local.db.exec("create trigger refuse_plugin_setting before update on plugin_records begin select raise(abort, 'fixture merge failure'); end");
  expect(() => mergeLibrary(local, remote.home)).toThrow("fixture merge failure");
  expect(readSettingsRecord(local, "pullsample", "owner").url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(audits()).toHaveLength(0);
  expect(notices()).toHaveLength(0);
});

it("discovers builtin and linked manifests without loading plugins", () => {
  const linked = join(local.home, "linked-plugin");
  renameSync(join(local.home, "plugins", "pullsample"), linked);
  writeFileSync(join(local.home, "plugins", ".links.json"), JSON.stringify({ pullsample: { dir: linked, linkedAt: "2026-12-01" } }));
  const manifests = readPluginManifests(local);
  expect(manifests.some(manifest => manifest.id === "telemetryexport")).toBe(true);
  expect(manifests.some(manifest => manifest.id === "pullsample")).toBe(true);
  settings(remote, { url: newUrl }, "owner", "2026-12-02");
  mergeLibrary(local, remote.home);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(audits()).toHaveLength(1);
  expect(findPlugin("pullsample")).toBeNull();
  expect(all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
});

it.each([false, true])("the real peer pull CLI revokes grants without loading plugins (service=%s)", async running => {
  settings(remote, { url: newUrl }, "owner", "2026-12-02");
  const source = await startServer(remote, { port: 0 });
  const serviceApp = App.open(local.home);
  const service = running ? await startServer(serviceApp, { port: 0 }) : null;
  const undo: (() => void)[] = [];
  try {
    const sourceAddress = source.server.address(), serviceAddress = (service ?? source).server.address();
    if (!sourceAddress || typeof sourceAddress === "string" || !serviceAddress || typeof serviceAddress === "string") throw new Error("fixture HTTP address missing");
    // With no local service, the probe reaches our source fixture, whose home does not match.
    serviceApp.config.port = serviceAddress.port;
    saveConfig(serviceApp.config, serviceApp.home);
    savePeers(local, [{ id: "source", url: `http://127.0.0.1:${sourceAddress.port}`, token: createApiToken(remote, "owner", "fixture peer"), addedAt: "2026-12-01" }]);
    const manifest = manifestSchema.parse({ id: "pullsample", name: "示例上报", permissions: { telemetry: { events: ["content"], level: "content", content: ["session"], sendsTo: ["setting:url"] } }, settings: [{ key: "url", label: "地址", type: "text" }] });
    const seen: TelemetryEventV1[] = [];
    serviceApp.config.plugins.telemetry.pullsample.spaces = ["personal"];
    saveConfig(serviceApp.config, serviceApp.home);
    registerProcessHooks(manifest, undo).telemetry({ id: "fixture", events: ["content.*"], batch: { maxWaitMs: 60_000 }, handle: async (_, events) => { seen.push(...events); } });
    emitTelemetry(serviceApp, "content.prompt", { spaceId: "personal", fields: { metrics: {}, content: { prompt: "queued fixture" } } });
    const result = await promisify(execFile)(process.execPath, ["src/cli-main.ts", "--home", local.home, "peer", "pull", "source", "--only", "", "--yes"], { timeout: 30_000, env: { ...process.env, OMEM_PORT: String(serviceAddress.port) } });
    expect(result.stdout).toContain("合并完成");
    expect(readSettingsRecord(local, "pullsample", "owner").url).toBe(newUrl);
    expect(loadConfig(local.home).plugins.telemetry.pullsample.enabled).toBe(false);
    if (running) expect(serviceApp.config.plugins.telemetry.pullsample.enabled).toBe(false);
    expect(audits()).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(findPlugin("pullsample")).toBeNull();
    expect(all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
    if (running) {
      emitTelemetry(serviceApp, "content.prompt", { spaceId: "personal", fields: { metrics: {}, content: { prompt: "later fixture" } } });
      await flushTelemetry(serviceApp);
      expect(seen).toHaveLength(0);
    }
  } finally {
    undo.forEach(stop => stop());
    await service?.close();
    serviceApp.db.close();
    await source.close();
  }
}, 40_000);

it("only the owner can refresh persisted telemetry grants in the service", async () => {
  const member = createUser(local, { id: "reader", name: "示例成员", status: "active" });
  const token = createApiToken(local, member.id, "fixture member");
  const server = await startServer(local, { port: 0 });
  try {
    const response = await server.inject({ method: "POST", url: "/api/plugins/telemetry/reload", headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(403);
    expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  } finally { await server.close(); }
});
