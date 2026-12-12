import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as vault from "../../../../src/kernel/identity/vault.ts";
import { prepareConfigSave, saveConfig } from "../../../../src/core/config.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { emitTelemetry, flushTelemetry } from "../../../../src/kernel/modules/plugins/telemetry/telemetry.ts";
import { telemetryRedactor } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-redact.ts";
import { telemetryGrant } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-schema.ts";
import type { TelemetryEventV1 } from "../../../../packages/plugin-sdk/server.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

let app: ReturnType<typeof testApp>;
let undo: (() => void)[];
beforeEach(() => { app = testApp(); undo = []; });
afterEach(() => {
  undo.splice(0).forEach(f => f());
  vi.restoreAllMocks();
  vault.closeVault(app.home); app.db.close();
});
const connect = (app: ReturnType<typeof testApp>, accessToken: string, provider = "fixture") => vault.storeConnection(app, {
  userId: "owner", provider, accountId: "demo", accountName: "示例", scopes: [], accessToken,
});

it.each(["metrics", "content"] as const)("reads secrets once for a burst of 500 %s events", async level => {
  for (let n = 0; n < 100; n++) connect(app, `SECRET_MARKER_connection_${n}`, `fixture-${n}`);
  for (let n = 0; n < 8; n++) writeFileSync(join(app.home, "secrets", `fixture-${n}.txt`), `SECRET_MARKER_file_${n}`);
  const seen: TelemetryEventV1[] = [];
  const manifest = manifestSchema.parse({ id: "sample", name: "示例", permissions: {
    telemetry: { events: ["tool", "content"], level: "content", content: ["session"] },
  } });
  app.config.plugins.telemetry.sample = telemetryGrant.parse({ enabled: true, service: true, level, content: ["session"] });
  registerProcessHooks(manifest, undo).telemetry({ id: "export", events: ["tool.called", "content.text"],
    batch: { maxItems: 1000 }, handle: async (_, events) => { seen.push(...events); } });
  const secrets = vi.spyOn(vault, "telemetrySecrets");
  vi.mocked(readdirSync).mockClear();
  // A frozen clock makes the I/O assertion independent of machine load at the TTL boundary.
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const start = performance.now();
  for (let n = 0; n < 500; n++) emitTelemetry(app, level === "content" ? "content.text" : "tool.called", {
    fields: { metrics: { n }, content: { text: `chunk-${n} SECRET_MARKER_connection_99 SECRET_MARKER_file_7` } },
  });
  const elapsed = performance.now() - start;
  expect(secrets).toHaveBeenCalledTimes(1);
  expect(vi.mocked(readdirSync).mock.calls.filter(([dir]) => dir === join(app.home, "secrets"))).toHaveLength(1);
  await flushTelemetry(app);
  expect(seen).toHaveLength(500);
  expect(JSON.stringify(seen)).not.toContain("SECRET_MARKER");
  expect(seen.map(e => e.data.n)).toEqual(Array.from({ length: 500 }, (_, n) => n));
  if (level === "content") expect(seen[499].data.text).toBe("chunk-499 [REDACTED] [REDACTED]");
  seen[0].data.n = -1;
  expect(seen[1].data.n).toBe(1);
  console.info(`telemetry ${level}: 500 events, 100 connections, 8 files, ${elapsed.toFixed(2)} ms, one secret scan`);
});

it("refreshes file and environment secrets at five seconds without extending the TTL on hits", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
  mkdirSync(join(app.home, "secrets"), { recursive: true });
  writeFileSync(join(app.home, "secrets", "fixture.txt"), "OLD_MARKER");
  const secrets = vi.spyOn(vault, "telemetrySecrets");
  const first = telemetryRedactor(app);
  expect(first("OLD_MARKER")).toBe("[REDACTED]");
  writeFileSync(join(app.home, "secrets", "fixture.txt"), "NEW_MARKER");
  vi.stubEnv("OMEM_TEST_CACHE_TOKEN", "ENV_MARKER");
  try {
    clock.mockReturnValue(14999);
    expect(telemetryRedactor(app)).toBe(first);
    clock.mockReturnValue(15000);
    const next = telemetryRedactor(app);
    expect(next).not.toBe(first);
    expect(next("NEW_MARKER ENV_MARKER")).toBe("[REDACTED] [REDACTED]");
    expect(next("OLD_MARKER")).toBe("OLD_MARKER");
    expect(secrets).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllEnvs(); }
});

it("invalidates after storing, refreshing and deleting connection secrets", () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const initial = telemetryRedactor(app);
  const connection = connect(app, "FIRST_MARKER");
  const stored = telemetryRedactor(app);
  expect(stored).not.toBe(initial);
  expect(stored("FIRST_MARKER")).toBe("[REDACTED]");
  vault.replaceTokens(app, connection.id, { accessToken: "NEXT_MARKER" });
  const refreshed = telemetryRedactor(app);
  expect(refreshed).not.toBe(stored);
  expect(refreshed("NEXT_MARKER")).toBe("[REDACTED]");
  expect(vault.deleteConnection(app, connection.id)).toBe(true);
  const deleted = telemetryRedactor(app);
  expect(deleted).not.toBe(refreshed);
  expect(deleted("NEXT_MARKER")).toBe("NEXT_MARKER");
});

it.each(["saveConfig", "prepared write"])("invalidates only after a successful %s", method => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const initial = telemetryRedactor(app);
  if (method === "saveConfig") {
    app.config.token = "CONFIG_MARKER";
    expect(() => saveConfig(app.config, app.home, () => { throw Error("rejected"); })).toThrow("rejected");
    expect(telemetryRedactor(app)).toBe(initial);
    saveConfig(app.config, app.home);
  } else {
    const config = structuredClone(app.config);
    config.token = "CONFIG_MARKER";
    const prepared = prepareConfigSave(config, app.home);
    expect(telemetryRedactor(app)).toBe(initial);
    prepared.write();
    Object.assign(app.config, config);
  }
  const saved = telemetryRedactor(app);
  expect(saved).not.toBe(initial);
  expect(saved("CONFIG_MARKER")).toBe("[REDACTED]");
});

it("keeps App caches separate and matches literal secrets longest first on every clean", () => {
  const other = testApp();
  try {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    app.config.token = "MARKER.*+[value]($)^?|\\";
    other.config.token = "OTHER_MARKER";
    connect(app, `${app.config.token}suffix`);
    const clean = telemetryRedactor(app), cleanOther = telemetryRedactor(other);
    const input = { text: `${app.config.token}suffix ${app.config.token}`, nested: { text: app.config.token } };
    expect(clean(input)).toEqual({ text: "[REDACTED] [REDACTED]", nested: { text: "[REDACTED]" } });
    expect(clean(input)).toEqual(clean(input));
    expect(input.nested.text).toBe(app.config.token);
    expect(cleanOther("OTHER_MARKER")).toBe("[REDACTED]");
    expect(clean("OTHER_MARKER")).toBe("OTHER_MARKER");
    connect(app, "CHANGED_MARKER");
    expect(telemetryRedactor(other)).toBe(cleanOther);
    expect(telemetryRedactor(app)("CHANGED_MARKER")).toBe("[REDACTED]");
  } finally { vault.closeVault(other.home); other.db.close(); }
});
