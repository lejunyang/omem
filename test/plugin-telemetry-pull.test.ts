import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { all, run } from "../src/core/db.ts";
import { loadConfig, saveConfig } from "../src/core/config.ts";
import { mergeLibrary } from "../src/core/pull.ts";
import { forgetPlugin, getPlugin, loadPlugins } from "../src/plugins/registry.ts";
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

beforeEach(async () => {
  local = testApp();
  remote = testApp();
  const root = join(local.home, "plugins"), dir = join(root, "pullsample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), `id: pullsample
name: 示例上报
settings: [{ key: url, label: 地址, type: text }, { key: other, label: 其他, type: text }]
permissions:
  telemetry: { events: [run, content], level: content, content: [session], sendsTo: ["setting:url", "https://static.example.org"] }
`);
  await loadPlugins(local, [{ dir: root, source: "data" }]);
  settings(local, { url: oldUrl });
  local.config.plugins.telemetry.pullsample = telemetryGrant.parse({ enabled: true, level: "content", content: ["session"] });
  saveConfig(local.config, local.home);
});
afterEach(() => {
  forgetPlugin("pullsample");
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
  expect(getPlugin("pullsample").env.settings(local, "owner").url).toBe(newUrl);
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
