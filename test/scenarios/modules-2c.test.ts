import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import "../../src/main.ts";
import { toolList } from "../../src/agents/tools.ts";
import { roleNames } from "../../src/kernel/agent/role-catalog.ts";
import { ROUTE_RULES } from "../../src/kernel/identity/routes.ts";
import { moduleSwitch, modules, resolveDisabled, syncModules } from "../../src/kernel/modules/host.ts";
import { contextActive } from "../../src/kernel/modules/context-state.ts";
import { disabledRunModule, handlers } from "../../src/kernel/runs/handlers.ts";
import { loops, sharedPair, work } from "./modules-2c-cases.ts";

it("2c 成对与全关：只移除关着环节的登记，重开恢复；事项、记忆、Wiki 仍在", async () => {
  const shape = () => ({
    tools: toolList().map(t => t.name),
    roles: [...roleNames],
    runKinds: [...handlers.keys()],
    routes: Object.keys(ROUTE_RULES),
  });
  syncModules({});
  const allOn = shape();
  const manifest = new Map(modules().map(m => [m.id, m]));
  const lookup = () => undefined;
  try {
    for (const pair of [...loops.flatMap((a, i) => loops.slice(i + 1).map(b => [a, b])), loops]) {
      const off = resolveDisabled(modules(), pair).off;
      syncModules({ modules: { disabled: pair } });
      expect(moduleSwitch().off.map(m => m.id).sort()).toEqual([...off.keys()].sort());
      for (const id of loops) {
        const { kind, input } = work[id];
        expect(await disabledRunModule({ kind, input: JSON.stringify(input) }, lookup), id).toBe(off.has(id) ? id : undefined);
        const m = manifest.get(id)!;
        for (const r of m.roles ?? []) expect(roleNames.some(name => name === r.name), r.name).toBe(!off.has(id));
        for (const rule of Object.keys(m.routes?.rules ?? {})) expect(Object.hasOwn(ROUTE_RULES, rule), rule).toBe(!off.has(id));
      }
      for (const kind of ["items", "memory", "pages"]) expect(contextActive(kind), kind).toBe(true);
      expect(await disabledRunModule({ kind: "agent", input: "{}" }, lookup)).toBeUndefined();
      expect(handlers.has("heartbeat")).toBe(true);
      expect(await disabledRunModule({ kind: "wake", input: "{}" }, lookup)).toBeUndefined();
      expect(await disabledRunModule({ kind: "wake", input: '{"supervisorTimer":true}' }, lookup))
        .toBe(off.has("supervise") ? "supervise" : undefined);
      syncModules({});
      expect(shape()).toEqual(allOn);
    }
  } finally { syncModules({}); }
});

it("2c 真实启动：成对禁用、全关、重启重开，失效队列和通知不补送", () => {
  const temp = mkdtempSync(join(tmpdir(), "omem-2c-"));
  const env = Object.fromEntries(["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL"]
    .flatMap(k => process.env[k] === undefined ? [] : [[k, process.env[k]!]]));
  const go = (home: string, disabled: readonly string[], phase: "off" | "on") => {
    writeFileSync(join(home, "config.json"), JSON.stringify({
      modules: { disabled: ["lark", ...disabled] },
      auth: { enabled: true }, token: "r3-fixture-only",
      embeddings: { provider: "none" },
      agents: { default: "fake", profiles: [{
        id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
        env: { FAKE_MODE: "thread" },
      }] },
    }));
    const child = spawnSync(process.execPath, ["test/scenarios/modules-2c-native.ts", home, phase, ...disabled], {
      env: {
        ...env, PATH: process.platform === "win32" ? env.SystemRoot + "\\System32" : "/usr/bin:/bin",
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, OMEM_HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
      }, windowsHide: true, encoding: "utf8", timeout: 50_000,
    });
    expect(child.status, child.error?.message ?? child.stdout + child.stderr).toBe(0);
    expect(child.stdout).toContain("2c 完成 " + phase);
  };
  try {
    const pair = join(temp, "pair"), all = join(temp, "all");
    mkdirSync(pair); mkdirSync(all);
    go(pair, sharedPair, "off");
    go(all, loops, "off");
    go(all, [], "on");
  } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
}, 160_000);
