import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { releaseBackgroundSessions } from "../../../../src/kernel/agent/session/background-sessions.ts";
import { archiveSession } from "../../../../src/kernel/agent/session/session-archive.ts";
import { runAcp } from "../../../../src/kernel/agent/acp/run-acp.ts";
import { codexArgs, claudeArgs } from "../../../../src/kernel/agent/backends/cli.ts";
import { runRole, type RoleRunInput } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { await releaseBackgroundSessions(); for (const f of cleanups.splice(0)) await f(); });

async function setup(usage = "200,600,601", delay = "0") {
  const app = await testApp();
  const log = join(app.home, "deleted.txt");
  const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "background", FAKE_USAGE: usage, FAKE_DELAY: delay, FAKE_DELETE_LOG: log } });
  app.config.agents.default = "fake";
  app.config.agents.profiles = [profile];
  const server = await startServer(app, { port: 0, quiet: true });
  cleanups.push(() => server.close());
  const invoke = async (extra: Partial<RoleRunInput> = {}) => {
    const runId = extra.runId ?? (await createRun(app, { userId: "owner", kind: "ingest", spaceId: extra.spaceId ?? "personal", title: "测试材料整理" })).id;
    const result = await runRole(app, { role: "ingest", spaceId: "personal", task: "读取本轮材料", runId, reuseSession: true, ...extra });
    return { ...JSON.parse(result.text), runId, contextUsage: result.contextUsage } as { session: string; turn: number; prompt: string; commandResult?: string; runId: string; contextUsage?: { used: number; size: number } };
  };
  const deleted = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { app, invoke, deleted, profile };
}

describe("background sessions", () => {
  it("reuses instructions and MCP scope, attributes tools to each run, rotates above 60%", async () => {
    const { app, invoke, deleted } = await setup();
    const first = await invoke();
    expect(await all(app.db, "select session_id,ready from session_cleanup")).toEqual([{ session_id: first.session, ready: 0 }]);
    const second = await invoke({ task: "第二份材料" });
    const third = await invoke();
    const fourth = await invoke();
    expect(first.prompt).toContain("# 角色：");
    expect(second).toMatchObject({ session: first.session, turn: 2, contextUsage: { used: 600, size: 1000 } });
    expect(second.prompt).not.toContain("# 角色：");
    expect(second.prompt).toContain("第二份材料");
    expect(third.session).toBe(first.session);
    expect(deleted()).toContain(first.session);
    expect(fourth.session).not.toBe(first.session);
    expect(fourth.prompt).toContain("# 角色：");
    const calls = await all<{ run_id: string }>(app.db, "select run_id from memory_rejections where tool = 'remember' order by rowid");
    expect(calls.map((c) => c.run_id)).toEqual([first.runId, second.runId, third.runId, fourth.runId]);
  }, 60000);

  it("hands each pooled turn's approval to its wrapper using the live session token", async () => {
    const { app, invoke, profile } = await setup("200");
    profile.env.FAKE_EXEC_ACME = "1";
    const bin = join(app.home, "bin");
    mkdirSync(bin, { recursive: true });
    if (process.platform === "win32") writeFileSync(join(bin, "acme.cmd"), "@echo executed %1\r\n");
    else writeFileSync(join(bin, "acme"), '#!/bin/sh\necho executed "$1"\n', { mode: 0o755 });
    app.config.security.operationRules = [{ id: "write", enabled: true, revision: 1, action: "approve",
      match: { kind: "command", executable: "acme" }, approval: { waitSeconds: 1 } }];
    const pending = async () => (await listAsks(app, { status: "pending" })).filter(a => a.handler === "command-gate");
    const approve = async () => {
      await expect.poll(async () => (await pending()).length, { timeout: 5000 }).toBe(1);
      const [ask] = await pending();
      await answerAsk(app, ask.id, { approved: true, choice: 0, by: "owner" });
      return ask.runId;
    };
    const first = invoke();
    const firstRun = await approve();
    const firstResult = await first;
    const { session } = firstResult;
    expect(firstResult).toMatchObject({ runId: firstRun, turn: 1, commandResult: "executed write" });
    const second = invoke();
    const secondRun = await approve();
    expect(secondRun).not.toBe(firstRun);
    expect(await second).toMatchObject({ session, runId: secondRun, turn: 2, commandResult: "executed write" });

    const late = await invoke();
    expect(late).toMatchObject({ session, turn: 3, commandResult: "refused" });
    expect(await approve()).toBe(late.runId);
    expect(await invoke({ runId: late.runId })).toMatchObject({ session, turn: 4, commandResult: "executed write" });
    expect((await listAsks(app)).filter(a => a.handler === "command-gate")).toHaveLength(3);
    expect(await all(app.db, "select json_extract(detail,'$.runId') runId from audit_events where action='command.allow' and json_extract(detail,'$.result')='使用已有授权' order by rowid"))
      .toEqual([firstRun, secondRun, late.runId, late.runId].map(runId => ({ runId })));
    expect(await invoke()).toMatchObject({ session, turn: 5, commandResult: "refused" });
    expect(await pending()).toHaveLength(1);
  }, 60000);

  it("does not reuse missing usage or an explicitly disabled pool", async () => {
    const { app, invoke, deleted } = await setup("");
    const first = await invoke();
    const second = await invoke();
    expect(second.session).not.toBe(first.session);
    expect(deleted()).toEqual([first.session, second.session]);
    app.config.sessions.background.enabled = false;
    const third = await invoke();
    expect(deleted()).toContain(third.session);
  }, 60000);

  it("separates roles, permissions and model changes; never shares a busy session", async () => {
    const { app, invoke, profile } = await setup("200", "80");
    const first = await invoke();
    const [a, b] = await Promise.all([invoke(), invoke()]);
    expect(a.session).not.toBe(b.session);
    const limited = await invoke({ denyTools: ["remember"] });
    expect(limited.session).not.toBe(first.session);
    const role = await invoke({ role: "heartbeat" });
    expect(role.session).not.toBe(first.session);
    profile.model = "another-model";
    const model = await invoke();
    expect(model.session).not.toBe(first.session);
    const space = await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const other = await invoke({ spaceId: space.id });
    expect(other.session).not.toBe(model.session);
  }, 60000);

  it("releases idle sessions, respects capacity, and preserves explicit resumable runs", async () => {
    const { app, invoke, deleted } = await setup("200");
    app.config.sessions.background.maxLive = 1;
    const first = await invoke();
    const second = await invoke({ role: "heartbeat" });
    expect(deleted()).toContain(first.session);
    await releaseBackgroundSessions(app);
    expect(deleted()).toContain(second.session);
    const persisted = await invoke({ persistSession: true });
    expect(deleted()).not.toContain(persisted.session);
    app.config.sessions.background.liveMinutes = 0.0001;
    const short = await invoke();
    await expect.poll(deleted, { timeout: 5000 }).toContain(short.session);
  }, 60000);

  it("requests CLI temporary sessions only for non-resumable runs", () => {
    const profile = agentProfileSchema.parse({ id: "cli", transport: "codex-cli", command: "codex" });
    const req = { cwd: ".", prompt: "测试" };
    expect(codexArgs(profile, req)).toContain("--ephemeral");
    expect(claudeArgs(profile, req)).toContain("--no-session-persistence");
    for (const keep of [{ persistSession: true }, { resumeSessionId: "existing" }]) {
      expect(codexArgs(profile, { ...req, ...keep })).not.toContain("--ephemeral");
      expect(claudeArgs(profile, { ...req, ...keep })).not.toContain("--no-session-persistence");
    }
  });

  it("has claude -p wait for omem's tools before its first turn", () => {
    const args = claudeArgs(agentProfileSchema.parse({ id: "cli", transport: "claude-cli", command: "claude" }), { cwd: ".", prompt: "测试", mcp: { url: "", token: "t", baseUrl: "http://127.0.0.1:1", stdio: { command: "node", args: [] } } });
    expect(JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.omem.alwaysLoad).toBe(true);
  });

  it("requires fresh usage each turn and ignores other sessions' measurements", async () => {
    const { invoke, profile, deleted } = await setup("200,none");
    profile.env.FAKE_OTHER_USAGE = "1";
    const first = await invoke();
    const second = await invoke();
    expect(second.session).toBe(first.session);
    expect(second.contextUsage).toBeUndefined();
    expect(deleted()).toContain(first.session);
    expect((await invoke()).session).not.toBe(first.session);
  }, 60000);

  it("discards a cancelled turn and does not reuse its partial context", async () => {
    const { invoke, deleted } = await setup("200", "500");
    const first = await invoke();
    const controller = new AbortController();
    const next = invoke({ signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(next).rejects.toThrow("CANCELLED");
    expect(deleted()).toContain(first.session);
    expect((await invoke()).session).not.toBe(first.session);
  }, 60000);

  it("archives through the configured command when ACP has no deletion capability", async () => {
    const { app, invoke, profile, deleted } = await setup("");
    delete profile.env.FAKE_DELETE_LOG;
    profile.archiveArgs = [resolve("test/fake-session-archive.ts"), join(app.home, "deleted.txt")];
    const first = await invoke();
    expect(deleted()).toEqual([first.session]);
    const persisted = await invoke({ persistSession: true });
    expect(deleted()).not.toContain(persisted.session);
    await expect(archiveSession(profile, "--all", app.home)).rejects.toThrow("无效的会话标识");
    // Already archived (a retry after an attempt that went through) or never saved: done, not a failure.
    await archiveSession({ ...profile, env: { ...profile.env, FAKE_ARCHIVE_GONE: "1" } }, "gone-1", app.home);
    await expect(archiveSession({ ...profile, env: { ...profile.env, FAKE_ARCHIVE_FAIL: "1" } }, "bad-1", app.home)).rejects.toThrow("退出码 1");
    await runAcp(profile, { cwd: app.home, prompt: "", probe: true }, () => {});
    expect(deleted()).toHaveLength(2); // openAcp and runAcp both release a probe; archive only once.
  }, 60000);

  it("prefers advertised protocol cleanup and surfaces unsupported or failed cleanup", async () => {
    const { app, invoke, profile, deleted } = await setup("");
    profile.archiveArgs = [resolve("test/fake-session-archive.ts"), join(app.home, "fallback.txt")];
    const first = await invoke();
    expect(deleted()).toEqual([first.session]);
    expect(existsSync(join(app.home, "fallback.txt"))).toBe(false);
    const statuses: string[] = [];
    const onEvent = (e: import("../../../../src/kernel/agent/types.ts").AgentEvent) => { if (e.type === "status") statuses.push(e.text); };
    delete profile.env.FAKE_DELETE_LOG;
    profile.env.FAKE_ARCHIVE_FAIL = "1";
    await invoke({ onEvent });
    expect(statuses.some(s => s.includes("会话清理失败"))).toBe(true);
    profile.archiveArgs = [];
    await invoke({ onEvent });
    expect(statuses.some(s => s.includes("不支持自动清理"))).toBe(true);
  }, 60000);
});
