import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import "../../src/kernel/agent/jobs.ts";
import { codeChainFor } from "../../src/loops/coding/tasks/code-chain.ts";
import { listTasks } from "../../src/loops/coding/tasks/code-tasks.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, setRunOutput } from "../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../src/kernel/agent/session/sessions.ts";
import { createThread } from "../../src/kernel/agent/session/threads.ts";
import { changedSettings, sectionByPath, settingsPatch, settingsView } from "../../src/kernel/identity/settings-sections.ts";
import { agentProfileSchema, configSchema, loadConfig, saveConfig } from "../../src/core/config.ts";
import { run, dbLater } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { moduleConfig } from "../../src/kernel/modules/config.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { startServer } from "../../src/app/http/server.ts";
import { config as designConfig } from "../../src/loops/uidesign/module/data.ts";
import { listChecks } from "../../src/loops/uidesign/checks.ts";
import { setOpenProductionForTests, watchMigratedCompare } from "../../src/loops/uidesign/compare-migrated.ts";
import { lintFinishedTask } from "../../src/loops/uidesign/finish-lint.ts";
import { recordStage } from "../../src/loops/uidesign/protos/promote.ts";
import { getProto } from "../../src/loops/uidesign/protos/index.ts";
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
  // Best effort: on Windows a child process that has not exited yet keeps the directory busy.
  for (const home of homes.splice(0)) try { rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* left for the temp sweep */ }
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

it("读取配置保留模块顶层键和原值，保存其他设置时仍在", async () => {
  const value = { active: false, count: 8, extra: { future: true } };
  const home = homeWith({ samplemodule: value });
  const config = loadConfig(home);
  expect(config).toHaveProperty("samplemodule", value);
  expect(moduleConfig({ config }, "samplemodule", schema)).toEqual({ active: false, count: 8 });
  config.language = "en";
  await saveConfig(config, home);
  expect(saved(home).samplemodule).toEqual(value);
  expect(loadConfig(home)).toHaveProperty("samplemodule", value);
});

it("三方合并保留另一方改过的模块键，并更新保存对象", async () => {
  const home = homeWith({ samplemodule: { active: true, count: 3 } });
  const config = loadConfig(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ samplemodule: { active: false, count: 9 }, futuremodule: { setting: 1 } }));
  config.language = "en";
  await saveConfig(config, home);
  expect(saved(home)).toMatchObject({ language: "en", samplemodule: { active: false, count: 9 }, futuremodule: { setting: 1 } });
  expect(config).toHaveProperty("samplemodule", { active: false, count: 9 });
  expect(config).toHaveProperty("futuremodule", { setting: 1 });
});

it("公共 schema 解析后保存仍保留模块键和原值", async () => {
  const value = { lintOnFinish: false, compareOnMigrated: false, future: { mode: "custom" } };
  const home = homeWith({ uidesign: value, samplemodule: { active: false } });
  const config = configSchema.parse(structuredClone(loadConfig(home)));
  config.language = "en";
  await saveConfig(config, home);
  expect(saved(home)).toMatchObject({ language: "en", uidesign: value, samplemodule: { active: false } });
  expect(loadConfig(home)).toHaveProperty("uidesign", value);
});

it.each([false, true])("保存成员助手设置后保留设计模块的关闭选项（模块关闭：%s）", async (disabled) => {
  const value = { lintOnFinish: false, compareOnMigrated: false, future: { mode: "custom" } };
  const home = homeWith({ modules: { disabled: disabled ? ["uidesign"] : [] }, uidesign: value });
  const app = await testApp(home);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const response = await server.inject({ method: "PUT", url: "/api/members/assist", payload: { defaults: { today: false } } });
    expect(response.statusCode, response.body).toBe(200);
    expect(app.config.members.assist.defaults.today).toBe(false);
    expect(app.config).toHaveProperty("uidesign", value);
    expect(saved(home).uidesign).toEqual(value);
    expect(loadConfig(home)).toHaveProperty("uidesign", value);
  } finally { await server.close(); app.db.close(); }
});

it("PUT 保存其他设置时保留设计模块的键，以及文件里其他进程的改动", async () => {
  const value = { lintOnFinish: false, compareOnMigrated: false };
  const home = homeWith({ uidesign: value });
  const app = await testApp(home);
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

it("设计模块的已有配置读回不变，缺省值仍是两个开关都开", () => {
  expect(configSchema.shape).not.toHaveProperty("uidesign");
  const config = loadConfig(homeWith({}));
  expect(moduleConfig({ config }, "uidesign", designConfig.schema)).toEqual({ lintOnFinish: true, compareOnMigrated: true });
  expect(settingsView(config, s => s === "assistant", true)).toHaveProperty("uidesign", { lintOnFinish: true, compareOnMigrated: true });
  const value = { lintOnFinish: false, compareOnMigrated: false };
  const old = loadConfig(homeWith({ uidesign: value }));
  expect(old).toHaveProperty("uidesign", value);
  expect(moduleConfig({ config: old }, "uidesign", designConfig.schema)).toEqual(value);
});

it("模块配置归清单声明的分区，保存时按 schema 校验和分区权限处理", async () => {
  const home = homeWith({});
  const app = await testApp(home);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    expect(sectionByPath.uidesign).toBe("assistant");
    expect((await server.inject({ url: "/api/settings?section=system" })).json().config).not.toHaveProperty("uidesign");
    const invalid = await server.inject({ method: "PUT", url: "/api/settings", payload: { language: "en", uidesign: { lintOnFinish: "wrong" } } });
    expect(invalid.statusCode).toBe(400);
    expect(saved(home)).not.toHaveProperty("language", "en");
    const next = configSchema.parse(settingsPatch(app.config, { uidesign: { lintOnFinish: false } }));
    expect(() => changedSettings(app.config, next, s => s === "system", false)).toThrow("没有修改设置 uidesign 的权限");
    expect(changedSettings(app.config, next, s => s === "assistant", false)).toEqual({ assistant: ["uidesign"] });
    const response = await server.inject({ method: "PUT", url: "/api/settings", payload: { uidesign: { lintOnFinish: false } } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().config.uidesign).toEqual({ lintOnFinish: false, compareOnMigrated: true });
    expect(saved(home).uidesign).toEqual({ lintOnFinish: false, compareOnMigrated: true });
  } finally { await server.close(); app.db.close(); }
});

it("关闭模块后设置不返回它、修改被拒，保存其他设置仍留着原值，重新打开后恢复", async () => {
  const value = { lintOnFinish: false, compareOnMigrated: false, future: { mode: "custom" } };
  const home = homeWith({ modules: { disabled: ["uidesign"] }, uidesign: value });
  const app = await testApp(home);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    expect(sectionByPath).not.toHaveProperty("uidesign");
    expect(() => moduleConfig(app, "uidesign", designConfig.schema)).toThrow("模块 uidesign 已关闭");
    for (const url of ["/api/settings", "/api/settings?section=assistant"]) {
      const response = await server.inject({ url });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().config).not.toHaveProperty("uidesign");
    }
    const refused = await server.inject({ method: "PUT", url: "/api/settings", payload: { language: "en", uidesign: { lintOnFinish: true } } });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain("模块已关闭");
    expect(app.config.language).not.toBe("en");
    expect(saved(home).uidesign).toEqual(value);
    const response = await server.inject({ method: "PUT", url: "/api/settings", payload: { language: "en" } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().config).not.toHaveProperty("uidesign");
    expect(saved(home).uidesign).toEqual(value);
    expect(loadConfig(home)).toHaveProperty("uidesign", value);
    syncModules({});
    expect(sectionByPath.uidesign).toBe("assistant");
    expect((await server.inject({ url: "/api/settings?section=assistant" })).json().config.uidesign).toEqual({ lintOnFinish: false, compareOnMigrated: false });
  } finally { await server.close(); app.db.close(); }
});

it("关闭设计模块时交付检查直接跳过，不解析模块配置", async () => {
  const app = await testApp(homeWith({ modules: { disabled: ["uidesign"] }, uidesign: { lintOnFinish: "wrong" } }));
  try {
    expect(await lintFinishedTask(app, { userId: "owner", rootId: "work", runId: "round", seq: 1, worktrees: [] }))
      .toEqual({ hold: false, note: null, reply: null, check: null });
    expect(await listChecks(app, null)).toEqual([]);
  } finally { app.db.close(); }
});

it("关闭设计模块时原型转正不自动对照，也不产生挂钩警告", async () => {
  const app = await testApp(homeWith({ modules: { disabled: ["uidesign"] } }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const open = vi.fn(async () => ({ error: "不应启动预览" }));
  setOpenProductionForTests(open);
  watchMigratedCompare();
  try {
    const at = "2026-12-12T00:00:00Z";
    await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,carrier,branch,status,version,confirmed_version,created_at,updated_at,stage,stages)
      values(?,?,?,?,?,?,?,?,?,1,1,?,?,?,?)`, "udp-disabled", "personal", "personal", "示例原型", "迁移示例页面", "owner", "repo", "proto/example", "confirmed", at, at, "confirmed", "[]");
    await recordStage(app, "udp-disabled", "migrated", { kind: "host" }, { runId: "promotion", version: 1 });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await getProto(app, "udp-disabled")).stage).toBe("migrated");
    expect(open).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(await listChecks(app, null)).toEqual([]);
  } finally { setOpenProductionForTests(null); warn.mockRestore(); app.db.close(); }
});

it("关闭设计模块时假 ACP Agent 经 finish_task 仍能交付一项到 done", async () => {
  const home = homeWith({ modules: { disabled: ["uidesign"] } });
  const app = await testApp(home);
  const toolLog = join(home, "fake-tools.jsonl");
  app.config.agents.profiles.push(agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks", FAKE_ONE_PER_TURN: "1", FAKE_TOOL_LOG: toolLog }, idleTimeoutMs: 60000 }));
  app.config.agents.default = "fake";
  const repo = join(home, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" } });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "refund.ts"), "export const refund = 0;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "初始示例");
  await createSpace(app, { id: "sample-web", name: "示例前端", kind: "repo", rootPath: repo });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "sample-web" });
    const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "sample-web", title: "交办", input: { conversationId: thread.id } });
    const root = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "sample-web", title: "示例退款", parentId: ask.id,
      input: { task: "退款只按未发货的行计算", repos: ["sample-web"], taskMode: true } });
    await codeChainFor(app, root);
    await run(app.db, "update runs set status = 'running' where id = ?", root.id);
    const out = await __testHandlers.get("code")!({ app, run: await getRun(app, root.id), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, root.id, type, data)), output: data => setRunOutput(app, root.id, data) });
    await setRunOutput(app, root.id, out ?? {});
    const calls = readFileSync(toolLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.filter(call => call.name === "finish_task" && call.args.task === "T1")).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ task: "T1" }), error: null }),
    ]);
    expect((await listTasks(app, root.id))[0]).toMatchObject({ seq: 1, state: "done" });
    expect(await listChecks(app, null)).toEqual([]);
  } finally { await releaseAll(); await server.close(); app.db.close(); }
}, 120_000);

it("真实 CLI：lint 保持输出和退出码，modules disable / enable 改开关且保留模块设置", async () => {
  const value = { lintOnFinish: false, compareOnMigrated: false };
  const home = homeWith({ uidesign: value });
  (await testApp(home)).db.close();
  const specDir = join(home, "library", "_uidesign", "example-shop");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "tokens.json"), JSON.stringify({ color: { text: "#111" } }));
  writeFileSync(join(specDir, "rules.yaml"), "rules:\n  - { id: token-color, level: error }\n");
  writeFileSync(join(home, "card.css"), ".card { color: #abc; }\n");
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--home", home, ...args], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  const lint = () => cli("uidesign", "lint", "card.css", "--dir", home, "--spec", "example-shop", "--json");
  const bad = lint();
  expect(bad.status, bad.stderr).toBe(1);
  expect(JSON.parse(bad.stdout).findings).toEqual([expect.objectContaining({ rule: "token-color", level: "error" })]);
  const disabled = cli("modules", "disable", "uidesign");
  expect(disabled.status, disabled.stderr).toBe(0);
  expect(disabled.stdout).toContain("模块 uidesign 已关闭");
  expect(saved(home).modules.disabled).toEqual(["uidesign"]);
  expect(saved(home).uidesign).toEqual(value);
  const off = lint();
  expect(off.status, off.stderr).toBe(1);
  expect(off.stderr).toContain("模块 uidesign 已关闭");
  expect(off.stdout).toBe("");
  const enabled = cli("modules", "enable", "uidesign");
  expect(enabled.status, enabled.stderr).toBe(0);
  expect(saved(home).modules.disabled).toEqual([]);
  expect(saved(home).uidesign).toEqual(value);
  writeFileSync(join(home, "card.css"), ".card { color: var(--color-text); }\n");
  const good = lint();
  expect(good.status, good.stderr).toBe(0);
  expect(JSON.parse(good.stdout).findings).toEqual([]);
}, 120_000); // six real CLI starts: over the default 20 s on a loaded CI runner
