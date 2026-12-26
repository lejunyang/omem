import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sqliteOnly, testApp } from "../../../helpers.ts";
import { all, run, dbBegun } from "../../../../src/core/db.ts";
import { loadConfig, saveConfig } from "../../../../src/core/config.ts";
import { mergeLibrary, overwriteLocal } from "../../../../src/kernel/peers/pull.ts";
import { findPlugin, manifestSchema, readPluginManifests } from "../../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { savePeers } from "../../../../src/kernel/peers/peers.ts";
import { App } from "../../../../src/core/app.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { emitTelemetry, flushTelemetry } from "../../../../src/kernel/modules/plugins/telemetry/telemetry.ts";
import type { TelemetryEventV1 } from "../../../../packages/plugin-sdk/server.ts";
import { readSettingsRecord, writeSettingsRecord } from "../../../../src/kernel/modules/plugins/store.ts";
import { telemetryGrant } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-schema.ts";

// Merges and overwrites between two data directories: only the SQLite file is pulled.
const pullIt = it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"));
let local: Awaited<ReturnType<typeof testApp>>, remote: Awaited<ReturnType<typeof testApp>>;
const oldUrl = "https://old.example.org", newUrl = "https://new.example.org";

async function settings(app: Awaited<ReturnType<typeof testApp>>, values: Record<string, unknown>, userId = "owner", at = "2026-12-01") {
  await writeSettingsRecord(app, "pullsample", userId, "personal", values);
  await run(app.db, "update plugin_records set updated_at = ? where id = ?", at, `pullsample:${userId}:_settings:values`);
}
const audits = () => all<{ detail: string }>(local.db, "select detail from audit_events where action = 'plugins.telemetry.destination' and target = 'pullsample'");
const notices = () => all(local.db, "select id from notifications where title = '示例上报 的上报授权已关闭'");
const backups: string[] = [];
async function overwrite() {
  remote.db.exec("pragma wal_checkpoint(truncate)");
  local.db.close();
  const backup = await overwriteLocal(local.home, remote.home);
  backups.push(backup);
  local = await App.open(local.home);
  return backup;
}

beforeEach(async () => {
  local = await testApp();
  remote = await testApp();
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
  await settings(local, { url: oldUrl });
  local.config.plugins.telemetry.pullsample = telemetryGrant.parse({ enabled: true, level: "content", content: ["session"] });
  await saveConfig(local.config, local.home);
});
afterEach(async () => {
  for (const app of [local, remote]) {
    await app.events.emit("close");
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
  for (const backup of backups.splice(0)) rmSync(backup, { recursive: true, force: true });
});

pullIt.each(["metrics", "meta", "content"] as const)("audits a pulled address at %s and persists content revocation only", async level => {
  local.config.plugins.telemetry.pullsample = telemetryGrant.parse({ enabled: true, level, content: level === "content" ? ["session"] : [] });
  await saveConfig(local.config, local.home);
  await settings(remote, { url: newUrl }, "owner", "2026-12-02");
  await mergeLibrary(local, remote.home);
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(newUrl);
  expect(findPlugin("pullsample")).toBeNull();
  expect(await all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(level !== "content");
  expect(loadConfig(local.home).plugins.telemetry.pullsample.enabled).toBe(level !== "content");
  expect(await audits()).toHaveLength(1);
  expect(JSON.parse((await audits())[0].detail)).toEqual({ before: [oldUrl, "https://static.example.org"], after: [newUrl, "https://static.example.org"], disabled: level === "content" });
  expect(await notices()).toHaveLength(level === "content" ? 1 : 0);
  await mergeLibrary(local, remote.home);
  expect(await audits()).toHaveLength(1);
  expect(await notices()).toHaveLength(level === "content" ? 1 : 0);
});

pullIt("revokes content when a pulled setting clears the address", async () => {
  await settings(remote, { url: "" }, "owner", "2026-12-02");
  await mergeLibrary(local, remote.home);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(JSON.parse((await audits())[0].detail).after).toEqual(["还没填地址", "https://static.example.org"]);
  expect(await notices()).toHaveLength(1);
});

pullIt("keeps authorization when only another setting changes or the remote setting is older", async () => {
  await settings(remote, { url: oldUrl, other: "changed" }, "owner", "2026-12-02");
  await mergeLibrary(local, remote.home);
  expect((await readSettingsRecord(local, "pullsample", "owner")).other).toBe("changed");
  await settings(remote, { url: newUrl }, "owner", "2026-12-01");
  await mergeLibrary(local, remote.home);
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(await audits()).toHaveLength(0);
  expect(await notices()).toHaveLength(0);
});

pullIt("does not treat pulled member settings as the owner's destination", async () => {
  await settings(remote, { url: newUrl }, "member", "2026-12-02");
  await mergeLibrary(local, remote.home);
  expect((await readSettingsRecord(local, "pullsample", "member")).url).toBe(newUrl);
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(await audits()).toHaveLength(0);
  expect(await notices()).toHaveLength(0);
});

pullIt("does not audit, notify or revoke content for a dry run", async () => {
  await settings(remote, { url: newUrl }, "owner", "2026-12-02");
  await mergeLibrary(local, remote.home, { dryRun: true });
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(await audits()).toHaveLength(0);
  expect(await notices()).toHaveLength(0);
});

pullIt("does not audit, notify or revoke content when the merge transaction rolls back", async () => {
  await settings(remote, { url: newUrl }, "owner", "2026-12-02");
  local.db.exec("create trigger refuse_plugin_setting before update on plugin_records begin select raise(abort, 'fixture merge failure'); end");
  await expect(() => mergeLibrary(local, remote.home)).rejects.toThrow("fixture merge failure");
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(await audits()).toHaveLength(0);
  expect(await notices()).toHaveLength(0);
});

pullIt("discovers builtin and linked manifests without loading plugins", async () => {
  const linked = join(local.home, "linked-plugin");
  renameSync(join(local.home, "plugins", "pullsample"), linked);
  writeFileSync(join(local.home, "plugins", ".links.json"), JSON.stringify({ pullsample: { dir: linked, linkedAt: "2026-12-01" } }));
  const manifests = readPluginManifests(local);
  expect(manifests.some(manifest => manifest.id === "telemetryexport")).toBe(true);
  expect(manifests.some(manifest => manifest.id === "pullsample")).toBe(true);
  await settings(remote, { url: newUrl }, "owner", "2026-12-02");
  await mergeLibrary(local, remote.home);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(await audits()).toHaveLength(1);
  expect(findPlugin("pullsample")).toBeNull();
  expect(await all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
});

pullIt.each([false, true])("the real peer pull CLI revokes grants without loading plugins (service=%s)", async running => {
  await settings(remote, { url: newUrl }, "owner", "2026-12-02");
  const source = await startServer(remote, { port: 0 });
  const serviceApp = await App.open(local.home);
  const service = running ? await startServer(serviceApp, { port: 0 }) : null;
  const undo: (() => void)[] = [];
  try {
    const sourceAddress = source.server.address(), serviceAddress = (service ?? source).server.address();
    if (!sourceAddress || typeof sourceAddress === "string" || !serviceAddress || typeof serviceAddress === "string") throw new Error("fixture HTTP address missing");
    // With no local service, the probe reaches our source fixture, whose home does not match.
    serviceApp.config.port = serviceAddress.port;
    await saveConfig(serviceApp.config, serviceApp.home);
    savePeers(local, [{ id: "source", url: `http://127.0.0.1:${sourceAddress.port}`, token: await createApiToken(remote, "owner", "fixture peer"), addedAt: "2026-12-01" }]);
    const manifest = manifestSchema.parse({ id: "pullsample", name: "示例上报", permissions: { telemetry: { events: ["content"], level: "content", content: ["session"], sendsTo: ["setting:url"] } }, settings: [{ key: "url", label: "地址", type: "text" }] });
    const seen: TelemetryEventV1[] = [];
    serviceApp.config.plugins.telemetry.pullsample.spaces = ["personal"];
    await saveConfig(serviceApp.config, serviceApp.home);
    registerProcessHooks(manifest, undo).telemetry({ id: "fixture", events: ["content.*"], batch: { maxWaitMs: 60_000 }, handle: async (_, events) => { seen.push(...events); } });
    emitTelemetry(serviceApp, "content.prompt", { spaceId: "personal", fields: { metrics: {}, content: { prompt: "queued fixture" } } }); await dbBegun();
    const result = await promisify(execFile)(process.execPath, ["src/cli-main.ts", "--home", local.home, "peer", "pull", "source", "--only", "", "--yes"], { timeout: 30_000, env: { ...process.env, OMEM_PORT: String(serviceAddress.port) } });
    expect(result.stdout).toContain("合并完成");
    expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(newUrl);
    expect(loadConfig(local.home).plugins.telemetry.pullsample.enabled).toBe(false);
    if (running) expect(serviceApp.config.plugins.telemetry.pullsample.enabled).toBe(false);
    expect(await audits()).toHaveLength(1);
    expect(await notices()).toHaveLength(1);
    expect(findPlugin("pullsample")).toBeNull();
    expect(await all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
    if (running) {
      emitTelemetry(serviceApp, "content.prompt", { spaceId: "personal", fields: { metrics: {}, content: { prompt: "later fixture" } } }); await dbBegun();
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

pullIt.each(["metrics", "meta", "content"] as const)("audits overwritten addresses at %s and revokes content only without loading plugins", async level => {
  local.config.plugins.telemetry.pullsample = telemetryGrant.parse({ enabled: true, level, content: level === "content" ? ["session"] : [] });
  await saveConfig(local.config, local.home);
  await settings(remote, { url: newUrl }, "owner", "2026-11-01"); // Overwrite replaces even an older setting.
  const backup = await overwrite();
  const previous = await App.open(backup);
  try { expect((await readSettingsRecord(previous, "pullsample", "owner")).url).toBe(oldUrl); }
  finally { previous.db.close(); }
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(newUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(level !== "content");
  expect(loadConfig(local.home).plugins.telemetry.pullsample.enabled).toBe(level !== "content");
  expect(JSON.parse((await audits())[0].detail)).toEqual({ before: [oldUrl, "https://static.example.org"], after: [newUrl, "https://static.example.org"], disabled: level === "content" });
  expect(await audits()).toHaveLength(1);
  expect(await notices()).toHaveLength(level === "content" ? 1 : 0);
  expect(findPlugin("pullsample")).toBeNull();
  expect(await all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
});

pullIt("keeps authorization on overwrite when only unrelated or member settings change", async () => {
  await settings(remote, { url: oldUrl, other: "changed" });
  await settings(remote, { url: newUrl }, "member");
  await overwrite();
  expect((await readSettingsRecord(local, "pullsample", "owner")).other).toBe("changed");
  expect((await readSettingsRecord(local, "pullsample", "member")).url).toBe(newUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(await audits()).toHaveLength(0);
  expect(await notices()).toHaveLength(0);
});

pullIt.each(["empty", "missing", "default"])("checks overwritten %s settings using the manifest defaults", async mode => {
  const path = join(local.home, "plugins", "pullsample", "plugin.yaml");
  writeFileSync(path, `id: pullsample
name: 示例上报
settings: [{ key: url, label: 地址, type: text, default: "https://default.example.org" }]
permissions:
  telemetry: { events: [content], level: content, content: [session], sendsTo: ["setting:url"] }
`);
  if (mode === "empty") await settings(remote, { url: "" });
  if (mode === "default") {
    await run(local.db, "delete from plugin_records where plugin = 'pullsample'");
    await settings(remote, { url: newUrl });
  }
  await overwrite();
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(JSON.parse((await audits())[0].detail)).toEqual({
    before: [mode === "default" ? "https://default.example.org" : oldUrl],
    after: [mode === "empty" ? "还没填地址" : mode === "missing" ? "https://default.example.org" : newUrl], disabled: true,
  });
  expect(await notices()).toHaveLength(1);
});

pullIt("uses linked manifests and local settings only when overwriting", async () => {
  const linked = join(local.home, "linked-plugin");
  renameSync(join(local.home, "plugins", "pullsample"), linked);
  writeFileSync(join(local.home, "plugins", ".links.json"), JSON.stringify({ pullsample: { dir: linked, linkedAt: "2026-12-01" } }));
  await settings(remote, { url: newUrl });
  const remotePlugin = join(remote.home, "plugins", "remoteonly");
  mkdirSync(remotePlugin, { recursive: true });
  writeFileSync(join(remotePlugin, "plugin.yaml"), `id: remoteonly\nname: 对方插件\nsettings: [{ key: url, label: 地址, type: text }]\npermissions:\n  telemetry: { events: [content], level: content, content: [session], sendsTo: ["setting:url"] }\n`);
  local.config.plugins.telemetry.remoteonly = telemetryGrant.parse({ enabled: true, level: "content" });
  await saveConfig(local.config, local.home);
  await writeSettingsRecord(remote, "remoteonly", "owner", "personal", { url: newUrl });
  await overwrite();
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(local.config.plugins.telemetry.remoteonly.enabled).toBe(true);
  expect(await audits()).toHaveLength(1);
  expect(await notices()).toHaveLength(1);
  expect(findPlugin("pullsample")).toBeNull();
  expect(existsSync(linked)).toBe(true);
});

pullIt("leaves settings, authorization, audits and notices unchanged after overwrite rollback", async () => {
  await settings(remote, { url: newUrl });
  await run(remote.db, "insert into rules(id,name,description,trigger,actions,enabled,created_at,updated_at) values('rule_demo','示例规则','检查新材料','{}','[]',1,'2026-01-01','2026-01-01')");
  remote.db.exec("create trigger refuse_overwrite before update on rules begin select raise(abort, 'fixture overwrite failure'); end");
  remote.db.exec("pragma wal_checkpoint(truncate)");
  local.db.close();
  try { await expect(() => overwriteLocal(local.home, remote.home)).rejects.toThrow("fixture overwrite failure"); }
  finally { local = await App.open(local.home); }
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(oldUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  expect(await audits()).toHaveLength(0);
  expect(await notices()).toHaveLength(0);
});

pullIt("the real peer pull --overwrite CLI persists revocation before service restart", async () => {
  await settings(remote, { url: newUrl });
  const source = await startServer(remote, { port: 0 });
  const closedHome = local.home;
  try {
    const address = source.server.address();
    if (!address || typeof address === "string") throw new Error("fixture HTTP address missing");
    local.config.port = address.port;
    await saveConfig(local.config, local.home);
    savePeers(local, [{ id: "source", url: `http://127.0.0.1:${address.port}`, token: await createApiToken(remote, "owner", "fixture peer"), addedAt: "2026-12-01" }]);
    local.db.close();
    const result = await promisify(execFile)(process.execPath, ["src/cli-main.ts", "--home", closedHome, "peer", "pull", "source", "--overwrite", "--yes"], { timeout: 30_000, env: { ...process.env, OMEM_PORT: String(address.port) } });
    expect(result.stdout).toContain("原数据在");
  } finally {
    local = await App.open(closedHome);
    for (const name of readdirSync(dirname(closedHome))) if (name.startsWith(`${basename(closedHome)}.bak-`)) backups.push(join(dirname(closedHome), name));
    await source.close();
  }
  expect((await readSettingsRecord(local, "pullsample", "owner")).url).toBe(newUrl);
  expect(local.config.plugins.telemetry.pullsample.enabled).toBe(false);
  expect(loadConfig(local.home).plugins.telemetry.pullsample.enabled).toBe(false);
  expect(await audits()).toHaveLength(1);
  expect(await notices()).toHaveLength(1);
  expect(findPlugin("pullsample")).toBeNull();
  expect(await all(local.db, "select id from spaces where id = 'seeded'")).toHaveLength(0);
}, 40_000);

it("only the owner can refresh persisted telemetry grants in the service", async () => {
  const member = await createUser(local, { id: "reader", name: "示例成员", status: "active" });
  const token = await createApiToken(local, member.id, "fixture member");
  const server = await startServer(local, { port: 0 });
  try {
    const response = await server.inject({ method: "POST", url: "/api/plugins/telemetry/reload", headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(403);
    expect(local.config.plugins.telemetry.pullsample.enabled).toBe(true);
  } finally { await server.close(); }
});
