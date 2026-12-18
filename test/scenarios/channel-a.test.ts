// docs/v2/restructure/channels.md: Z1, scenario A. No external bot or account.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";

for (const [label, raw] of [
  ["飞书关闭的常规配置", false],
  ["飞书关闭的原始配置不解析", true],
] as const) it("Z1：" + label, () => {
  const home = mkdtempSync(join(tmpdir(), "omem-z1-"));
  try {
    writeFileSync(join(home, "config.json"), JSON.stringify({
      modules: { disabled: ["lark"] },
      telegram: { enabled: true, tokenEnv: "Z1_DEMO_TOKEN", ownerChatId: "1001" },
      webUrl: "http://127.0.0.1",
      // Require a token even on loopback: Chromium sees the anonymous remote visitor's login UI.
      token: "z1-fixture-only", auth: { enabled: true },
      sessions: { mergeMs: 0 },
      agents: { default: "fake", profiles: [{
        id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
        env: { FAKE_MODE: "channel-a" },
      }] },
      lark: { appId: raw ? 123 : "demo", appSecretEnv: "Z1_DEMO_LARK_SECRET" },
    }));
    const bin = join(home, "bin");
    mkdirSync(bin);
    // Sandbox the scenario's env, not just the config: don't inherit live secrets or provider/CLI login homes.
    const env = Object.fromEntries(["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL"]
      .flatMap(k => process.env[k] === undefined ? [] : [[k, process.env[k]!]]));
    const child = spawnSync(process.execPath, ["test/scenarios/channel-a-native.ts", home, raw ? "raw" : "normal"], {
      env: {
        ...env, PATH: process.platform === "win32" ? bin + ";" + env.SystemRoot + "\\System32" : bin + ":/usr/bin:/bin",
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, OMEM_HOME: home,
        GIT_CONFIG_NOSYSTEM: "1", Z1_DEMO_TOKEN: "fixture-only", Z1_DEMO_LARK_SECRET: "fixture-only",
        // Resolve Playwright in the runner; the isolated child cannot see the runner's browser cache.
        ...(process.env.OMEM_REQUIRE_Z1_BROWSER === "1" ? { OMEM_REQUIRE_Z1_BROWSER: "1", CHROMIUM: process.env.CHROMIUM ?? chromium.executablePath() } : {}),
      }, windowsHide: true, encoding: "utf8", timeout: 115000,
    });
    expect(child.status, child.error?.message ?? child.stdout + child.stderr).toBe(0);
    expect(child.stdout).toContain("Z1 服务与 Telegram 链路通过");
    if (process.env.OMEM_REQUIRE_Z1_BROWSER === "1") expect(child.stdout).toContain("Z1 Chromium 登录页通过");
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
}, 120000);
