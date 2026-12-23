import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gateUpgrade, keepForGate } from "../../../../src/kernel/agent/sandbox/conformance-gate.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import type { ConformanceFailure, ConformanceReport } from "../../../../src/kernel/agent/sandbox/sandbox-conformance.ts";

const support = sandboxSupport();
const failure = (id: string, plan = "代跑命令 · 本人的登录"): ConformanceFailure => ({ plan, id, name: "检查 " + id, reason: "夹具" });
const report = (available = true): ConformanceReport => ({ fingerprint: "f", at: "", durationMs: 1, available, plans: [], told: [], ...(available ? {} : { reason: "这台机器不支持沙箱" }) });
let root: string, home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gate-"));
  home = join(root, ".omem");
  mkdirSync(home);
  vi.stubEnv("HOME", root);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
/** The matrix, answering with each list in turn. */
const matrix = (...rounds: ConformanceFailure[][]) => {
  const seen: string[] = [];
  return { seen, run: async (own: string) => { seen.push(own); return { report: report(), failures: rounds[Math.min(seen.length, rounds.length) - 1]! }; } };
};

it("只有新版本才有的失败挡住更新，现在的版本也有的不挡", async () => {
  keepForGate(home, [failure("env-clean")]);
  expect((await gateUpgrade(home, matrix([failure("env-clean")]).run)).ok).toBe(true);
  const bad = await gateUpgrade(home, matrix([failure("env-clean"), failure("home-write-layer")]).run);
  expect(bad.ok).toBe(false);
  expect(bad.lines.join("\n")).toContain("检查 home-write-layer");
  expect(bad.lines.join("\n")).not.toContain("检查 env-clean");
});

it("偶然失败的再跑一次，计划没跑起来不算新版本的问题", async () => {
  keepForGate(home, []);
  const flaky = matrix([failure("home-write-layer")], []);
  expect((await gateUpgrade(home, flaky.run)).ok).toBe(true);
  expect(flaky.seen).toHaveLength(2);
  expect((await gateUpgrade(home, matrix([failure("plan")]).run)).ok).toBe(true);
});

it("没有可对照的结果、机器不支持沙箱时不挡", async () => {
  const never = vi.fn();
  expect(await gateUpgrade(home, never)).toMatchObject({ ok: true });
  expect(never).not.toHaveBeenCalled();
  keepForGate(home, []);
  expect(await gateUpgrade(home, async () => ({ report: report(false), failures: [] }))).toEqual({ ok: true, lines: ["这台机器不支持沙箱"] });
});

it("在自己的数据目录里跑，只带沙箱相关的设置，跑完删掉", async () => {
  keepForGate(home, []);
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { ownSandbox: { mode: "require" } }, security: {}, lark: { appSecret: "fixture" } }));
  let own = "";
  await gateUpgrade(home, async dir => {
    own = dir;
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toEqual({ agents: { ownSandbox: { mode: "require" } }, security: {} });
    return { report: report(), failures: [] };
  });
  expect(own).not.toBe(home);
  expect(existsSync(own)).toBe(false);
  expect(readdirSync(root)).toEqual([".omem"]);
});

it.skipIf(!support.ok)("脚本在真实的沙箱里跑完整张矩阵，不留下东西 " + (support.reason ?? ""), () => {
  const real = mkdtempSync(join("/var/tmp", "gate-home-"));
  try {
    writeFileSync(join(real, ".gitconfig"), "[user]\n\tname = Conformance\n\temail = conformance@example.test\n");
    // A command some plugin declares, installed on this machine: run for real, with no plugin loaded.
    const bin = join(real, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sample-cli"), '#!/bin/sh\nmkdir -p "$HOME/.sample-cache" && echo "sample-cli 1.0" > "$HOME/.sample-cache/version" && cat "$HOME/.sample-cache/version"\n', { mode: 0o755 });
    keepForGate(join(real, ".omem"), [], ["sample-cli"]);
    const before = readdirSync(real).sort();
    const r = spawnSync(process.execPath, ["scripts/sandbox-gate.ts", "--home", join(real, ".omem")], { encoding: "utf8", env: { ...process.env, HOME: real, PATH: bin + ":" + process.env.PATH }, timeout: 170_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\d+ 项通过，没有新的失败/);
    expect(readdirSync(real).sort()).toEqual(before);
  } finally { rmSync(real, { recursive: true, force: true }); }
}, 180_000);
