import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { connectHostSocket, detachHostsForShutdown, HostedChild, setHostGraceForTests, sweepAgentHosts, type HostRow } from "../../../src/kernel/agent/host/hosted.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { artifactInbox, listArtifacts } from "../../../src/kernel/agent/run/artifacts.ts";
import { __testHandlers, addRunEvent, createRun, flushRunText, getRun, setRunOutput, markRestarted } from "../../../src/kernel/agent/run/runs.ts";
import "../../../src/kernel/agent/jobs.ts";
import { forgetToolTokensForTests } from "../../../src/agents/tools.ts";
import type { AgentEvent } from "../../../src/kernel/agent/types.ts";
import type { App } from "../../../src/core/app.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run, dbLater } from "../../../src/core/db.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { rested, testApp } from "../../helpers.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { markOutOfQuota } from "../../../src/kernel/agent/backends/capacity.ts";
import { createThread, addMessage, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { threadTurn, releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { forgetRelayClientsForTests } from "../../../src/kernel/agent/ai/ai-relay-addr.ts";
import { setKey, useKeyHome } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { setRelayFetchForTests } from "../../../src/kernel/agent/ai/ai-relay.ts";

it("takes back the original AI even after routing and quota changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-held-ai-"));
  const env = { FAKE_MODE: "gap", FAKE_GAP_FILE: join(dir, "go"), FAKE_PROMPT_LOG: join(dir, "prompts") };
  const first = await startTurn(env);
  await until(() => first.seen.some(e => e.type === "text"));
  await first.stop();
  const app = await comeBack(first.home, first.port, env);
  app.config.agents.profiles.push(agentProfileSchema.parse({ id: "other", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }));
  app.config.agents.roles.coder = "other";
  app.config.agents.restartHold.enabled = false;
  app.config.agents.policy = policySchema.parse({ classes: { coding: { deny: ["ai:fake"], strict: true } } });
  await markOutOfQuota(app, app.config.agents.profiles[0], "示例额度用完", new Date(), new Date(Date.now() + 60_000), false);
  writeFileSync(env.FAKE_GAP_FILE, "go");
  const result = await runRole(app, { role: "coder", runId: first.runId, spaceId: "personal", task: "改功能" });
  expect(result.profileId).toBe("fake");
  expect(reply(result.reply).pid).toBe(first.row.agent_pid);
  expect(reply(result.reply).prompts).toBe(1);
});

it("takes back an in-progress conversation turn without a second prompt", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-held-chat-"));
  const env = { FAKE_MODE: "gap", FAKE_GAP_FILE: join(home, "go"), FAKE_PROMPT_LOG: join(home, "prompts") };
  const app = await omem(home, env);
  const server = await startServer(app, { port: 0, quiet: true });
  const port = Number(new URL(app.baseUrl).port);
  const t = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
  await addMessage(app, t.id, "user", "查示例材料");
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查材料", input: { conversationId: t.id } });
  await run(app.db, "update runs set status = 'running' where id = ?", r.id);
  const ctx = { app, run: r, signal: new AbortController().signal, event: async (type: string, data: unknown) => { await addRunEvent(app, r.id, type, data); }, output: (data: Record<string, unknown>) => setRunOutput(app, r.id, data) };
  void threadTurn(ctx, t.id, await threadMessages(app, t.id), "owner").catch(() => {});
  const host = await until(() => one<HostRow>(app.db, "select * from agent_hosts where run_id = ?", r.id));
  await until(() => existsSync(env.FAKE_PROMPT_LOG));
  detachHostsForShutdown();
  await releaseAll();
  await server.close();
  forgetToolTokensForTests();
  cleanups.push(async () => { await flushRunText(app, r.id); app.db.close(); });
  const next = await comeBack(home, port, env);
  writeFileSync(env.FAKE_GAP_FILE, "go");
  const result = await threadTurn({ ...ctx, app: next, run: await getRun(next, r.id), event: (type, data) => dbLater(async () => { await addRunEvent(next, r.id, type, data); }) }, t.id, await threadMessages(next, t.id), "owner");
  await flushRunText(next, r.id);
  expect(reply(result.text.replace(/^第一段\n?/, "")).pid).toBe(host.agent_pid);
  expect(readFileSync(env.FAKE_PROMPT_LOG, "utf8").trim().split("\n")).toHaveLength(1);
  expect(result.mode).toBe("resumed");
  const saved = await one<{ agent_session: string; turns: number }>(next.db, "select agent_session,turns from conversation_sessions where conversation_id = ? and person = 'owner'", t.id);
  expect(saved).toMatchObject({ agent_session: host.session_id, turns: 1 });
});

it("posts a restarted conversation's answer once, and keeps the delivered turn", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-held-reply-"));
  const env = { FAKE_MODE: "gap", FAKE_GAP_FILE: join(home, "go"), FAKE_PROMPT_LOG: join(home, "prompts") };
  const first = await omem(home, env);
  const server = await startServer(first, { port: 0, quiet: true });
  const port = Number(new URL(first.baseUrl).port);
  const t = await createThread(first, { channel: "web", spaceId: "personal", userId: "owner" });
  const messageId = await addMessage(first, t.id, "user", "查示例材料");
  const r = await createRun(first, { userId: "owner", kind: "ask", spaceId: "personal", title: "查材料", input: { conversationId: t.id, messageIds: [messageId] } });
  await run(first.db, "update runs set status = 'running' where id = ?", r.id);
  const context = async (app: App) => ({ app, run: await getRun(app, r.id), signal: new AbortController().signal,
    event: async (type: string, data: unknown) => { await addRunEvent(app, r.id, type, data); }, output: (data: Record<string, unknown>) => setRunOutput(app, r.id, data) });
  const answer = __testHandlers.get("ask")!;
  void answer(await context(first)).catch(() => {});
  await until(() => existsSync(env.FAKE_PROMPT_LOG));
  const host = (await one<HostRow>(first.db, "select * from agent_hosts where run_id = ?", r.id))!;
  detachHostsForShutdown(); await releaseAll(); await server.close(); forgetToolTokensForTests();
  cleanups.push(async () => { await flushRunText(first, r.id); first.db.close(); });
  const next = await comeBack(home, port, env);
  writeFileSync(env.FAKE_GAP_FILE, "go");
  const out = await answer(await context(next)) as { answer: string };
  expect(out.answer).toContain(`"pid":${host.agent_pid}`);
  expect(await answer(await context(next))).toEqual(out);
  expect((await threadMessages(next, t.id)).filter(m => m.role === "assistant")).toHaveLength(1);
  expect(readFileSync(env.FAKE_PROMPT_LOG, "utf8").trim().split("\n")).toHaveLength(1);
  await flushRunText(next, r.id);
});

/*
 * A turn that lives on through a restart of omem (src/kernel/agent/host/hosted.ts, agent-host.ts). Two App
 * instances on one data directory stand for the omem before and after the restart: the first one's
 * hosts are handed over (detachHostsForShutdown), its server stops and its tool tokens are forgotten,
 * as when the process goes away; the second one re-runs the turn the way a restarted run's handler does.
 */

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  setHostGraceForTests(null);
  setRelayFetchForTests(null);
  for (const f of cleanups.splice(0).reverse()) await f();
});

const alive = (pid: number | null | undefined) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function until<T>(what: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await what();
    if (v) return v;
    if (Date.now() > end) throw new Error("等待超时");
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function omem(home: string, env: Record<string, string>) {
  const app = await testApp(home);
  app.config.agents.default = "fake";
  app.config.agents.restartHold = { enabled: true, minutes: 5 };
  // Long idle limit: the first omem's turn is left hanging on purpose and must not stop the agent on its own.
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env, idleTimeoutMs: 600_000 })];
  return app;
}

/** The first omem starts a hosted turn; returns once its host has the turn, with what it reported. */
async function startTurn(env: Record<string, string>, opts: { persist?: boolean; artifacts?: boolean; configure?: (app: App) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), "omem-host-"));
  const app = await omem(home, env);
  const server = await startServer(app, { port: 0, quiet: true });
  const port = Number(new URL(app.baseUrl).port);
  opts.configure?.(app);
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "跨过重启的一轮" });
  await run(app.db, "update runs set status = 'running', started_at = ? where id = ?", new Date().toISOString(), r.id);
  const seen: AgentEvent[] = [];
  void runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: r.id, artifacts: opts.artifacts, onEvent: (e) => dbLater(async () => { seen.push(e); if (opts.persist) await addRunEvent(app, r.id, e.type, e); }) }).catch(() => {});
  const row = await until(() => one<HostRow>(app.db, "select * from agent_hosts where run_id = ?", r.id));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    detachHostsForShutdown();
    await server.close();
    forgetToolTokensForTests();
  };
  cleanups.push(async () => { await stop(); app.db.close(); });
  return { home, app, port, runId: r.id, row, seen, stop };
}

async function comeBack(home: string, port: number | undefined, env: Record<string, string>) {
  const app = await omem(home, env);
  cleanups.push(async () => { await rested(); app.db.close(); });
  if (port !== undefined) {
    const server = await startServer(app, { port, quiet: true });
    cleanups.push(() => server.close());
  }
  await markRestarted(app);
  return app;
}

const reply = (text: string | undefined) => JSON.parse(String(text).replace(/^第二段：/, "")) as { pid: number; prompts: number; toolError: boolean; search: string; permission: string; url: string };

it("restores a key relay client's token and uses the host address after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-held-key-"));
  const env = { FAKE_MODE: "gap", FAKE_GAP_FILE: join(dir, "go") };
  const configure = (app: App) => {
    app.config.ai.providers = [{ id: "example", name: "示例 API", kind: "openai-compatible", baseUrl: "https://api.example.com/v1", model: "example-model", backends: [] }] as never;
    useKeyHome(app.home);
    setKey(app.home, "example", "example-api-key");
    app.config.agents.profiles[0] = { ...app.config.agents.profiles[0], keyRef: "example", keyRelay: true, keyVars: ["OPENAI_API_KEY"],
      env: { ...app.config.agents.profiles[0].env, FAKE_RELAY_URL: `${app.baseUrl}/api/ai/relay/example/fake/openai/models` } };
  };
  const first = await startTurn(env, { configure });
  await until(() => first.seen.some(e => e.type === "text"));
  await first.stop();
  forgetRelayClientsForTests();
  const next = await comeBack(first.home, first.port, env);
  configure(next);
  setRelayFetchForTests(async (_url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer example-api-key");
    return new Response("relay-ok");
  });
  writeFileSync(env.FAKE_GAP_FILE, "go");
  const result = await runRole(next, { role: "coder", spaceId: "personal", runId: first.runId, task: "改功能" });
  const out = reply(result.reply) as ReturnType<typeof reply> & { relay: { status: number; body: string } };
  expect(out.relay).toEqual({ status: 200, body: "relay-ok" });
  expect(out.pid).toBe(first.row.agent_pid);
  expect(out.prompts).toBe(1);
});

it("connects to the same host after the main thread misses the startup deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-host-late-"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\omem-host-late-${process.pid}-${Date.now()}` : join(dir, "late.sock");
  const ready = join(dir, "ready");
  // Start the connect before there is a listening socket. A separate process then opens it
  // while this event loop is deliberately blocked, so delivery of the first error is late.
  const connecting = connectHostSocket(socket, false, () => false, 30);
  const child = spawn(process.execPath, ["-e", "const net=require('node:net'),fs=require('node:fs'); const s=net.createServer(c=>{c.end();s.close()}); s.listen(process.argv[1],()=>fs.writeFileSync(process.argv[2],'ready'));", socket, ready], { stdio: "ignore" });
  try {
    const until = performance.now() + 5_000;
    while (!existsSync(ready) && performance.now() < until) { /* let only the child run */ }
    const late = performance.now() + 40;
    while (performance.now() < late) { /* the connect deadline must pass on this thread */ }
    expect(existsSync(ready)).toBe(true);
    const connected = await connecting;
    connected.destroy();
    // An absent socket is still a finite failure; reattachment does not wait for a new host.
    await expect(connectHostSocket(join(dir, "missing.sock"), false, () => false, 20)).rejects.toThrow("连不上 Agent 宿主");
    await expect(connectHostSocket(join(dir, "missing.sock"), true, () => false, 20)).rejects.toThrow("连不上 Agent 宿主");
  } finally {
    child.kill();
    await connecting.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps what an agent said and how it exited for an omem that connects after it quit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-host-early-"));
  const id = `hearly${Date.now().toString(36)}`;
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\omem-host-${id}` : join(dir, `${id}.sock`);
  const key = "k".repeat(32);
  const log = join(dir, "host.log");
  const specPath = join(dir, "spec.json");
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string"));
  writeFileSync(specPath, JSON.stringify({ file: process.execPath, args: ["-e", "console.error('启动失败：示例的挂载错误'); process.exit(3)"], cwd: dir, env, socket, key, graceMs: 5_000, fds: 0, log }));
  spawn(process.execPath, [resolve("src/kernel/agent/host/agent-host.ts"), "launch", specPath], { stdio: "ignore", detached: true, windowsHide: true }).unref();
  // Connect only once the agent is gone: the host used to close before the first omem came, losing both.
  await until(() => existsSync(log) && readFileSync(log, "utf8").includes("连上之前退出"));
  const child = new HostedChild({ id, socket, key, attach: false });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const [code] = await once(child, "exit");
  expect(code).toBe(3);
  expect(stderr).toContain("启动失败：示例的挂载错误");
});

it("tells omem why an agent quit before omem connected: its stderr and exit come with the first hello", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-host-"));
  const app = await testApp(home);
  app.config.agents.default = "quits";
  app.config.agents.restartHold = { enabled: true, minutes: 5 };
  // Like a sandbox that cannot mount: says why on stderr and exits at once, before the first handshake.
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "quits", transport: "acp", command: process.execPath, args: ["-e", "console.error('启动失败：示例的挂载错误'); process.exit(3)"], idleTimeoutMs: 20_000 })];
  const server = await startServer(app, { port: 0, quiet: true });
  cleanups.push(async () => { detachHostsForShutdown(); await server.close(); forgetToolTokensForTests(); app.db.close(); });
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "一启动就退出" });
  await run(app.db, "update runs set status = 'running', started_at = ? where id = ?", new Date().toISOString(), r.id);
  const started = Date.now();
  await expect(runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: r.id })).rejects.toThrow(/启动失败：示例的挂载错误/);
  // Not the idle limit: the exit itself ends the turn.
  expect(Date.now() - started).toBeLessThan(15_000);
});

it("finishes a turn started before a restart under the next omem: same agent process, no new prompt, a tool call made in the gap succeeds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-gap-"));
  const env = { FAKE_MODE: "gap", FAKE_GAP_FILE: join(dir, "go"), FAKE_PROMPT_LOG: join(dir, "prompts.log") };
  const first = await startTurn(env, { artifacts: true });
  await until(() => first.seen.some((e) => e.type === "text" && e.text.includes("第一段")));
  const inbox = artifactInbox(first.app, first.runId);
  writeFileSync(join(inbox, "result.txt"), "交付文件");
  await first.stop();
  // The agent goes on while no omem is there: its search waits in the host for the next one.
  writeFileSync(env.FAKE_GAP_FILE, "go");
  await new Promise((r) => setTimeout(r, 800));

  const app = await comeBack(first.home, first.port, env);
  const seen: AgentEvent[] = [];
  const result = await runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: first.runId, artifacts: true, onEvent: (e) => seen.push(e) });
  const out = reply(result.reply);
  expect(out.pid).toBe(first.row.agent_pid);
  expect(out.prompts).toBe(1);
  expect(readFileSync(env.FAKE_PROMPT_LOG, "utf8").trim().split("\n")).toHaveLength(1);
  // The token the agent was started with works under the second omem, through the host's proxy.
  expect(out.toolError).toBe(false);
  expect(out.url).not.toContain(`:${first.port}`);
  // The reply is the whole turn's; what the first omem had already reported is not reported again.
  expect(result.text).toContain("第一段");
  expect(seen.some((e) => e.type === "text" && e.text.includes("第一段"))).toBe(false);
  expect(seen.some((e) => e.type === "text" && e.text.includes("第二段"))).toBe(true);
  expect(seen.some((e) => e.type === "status" && e.text.includes("接回重启前仍在运行"))).toBe(true);
  expect(await listArtifacts(app, first.runId)).toMatchObject([{ name: "result.txt", source: "agent", createdBy: "coder" }]);
  expect(seen.filter(e => e.type === "status" && e.text.includes("result.txt"))).toHaveLength(1);
  expect(existsSync(inbox)).toBe(false);
  // Done: the host and its agent go, and so does their row.
  await until(() => !alive(first.row.host_pid) && !alive(first.row.agent_pid));
  expect(await all(app.db, "select id from agent_hosts")).toEqual([]);
});

it("接回来的一轮上下文满了，也写交接换新会话接着做，不把收尾的话当成回答", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-held-full-"));
  const env = { FAKE_MODE: "long", FAKE_STEPS: "8", FAKE_GAP_FILE: join(dir, "go"), FAKE_PROMPT_LOG: join(dir, "prompts.log") };
  // 每步 2 万 token，十万就满，不许压缩。
  const limited = (app: App) => {
    useKeyHome(app.home);
    setKey(app.home, "example", "example-key");
    app.config.agents.profiles[0] = { ...app.config.agents.profiles[0], model: "ep-example", keyRef: "example", keyVars: ["OMEM_AI_KEY"], keyModels: ["ep-example"], keyLimits: { tpm: 400_000, compactTimes: 0 } };
  };
  const first = await startTurn(env, { configure: limited, artifacts: true });
  await until(() => first.seen.some((e) => e.type === "tool"));
  writeFileSync(join(artifactInbox(first.app, first.runId), "handover.txt"), "交接前留下的文件");
  await first.stop();
  const app = await comeBack(first.home, first.port, env);
  limited(app);
  writeFileSync(env.FAKE_GAP_FILE, "go");
  const seen: AgentEvent[] = [];
  const result = await runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: first.runId, artifacts: true, onEvent: (e) => seen.push(e) });
  expect(seen.some((e) => e.type === "status" && e.text.includes("接回重启前仍在运行"))).toBe(true);
  expect(result.text).toBe("做完了，共 8 步。");
  expect(seen.flatMap((e) => e.type === "text" ? [e.text] : []).join("")).toBe("做完了，共 8 步。");
  expect(await listArtifacts(app, first.runId)).toMatchObject([{ name: "handover.txt", source: "agent" }]);
  const receipts = seen.filter(e => e.type === "status" && e.text.includes("handover.txt"));
  expect(receipts).toHaveLength(1);
  expect(seen.indexOf(receipts[0])).toBeGreaterThan(seen.findLastIndex(e => e.type === "text"));
  const [, ask, second] = readFileSync(env.FAKE_PROMPT_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
  expect(ask).toContain("写一份交接");
  expect(second).toMatch(/<handover>\n交接：做到第 \d+ 步\n<\/handover>/);
  expect(second).toContain("改退款按钮");
  // 满了的那个进程先退掉，新会话才接它的位置。
  await until(async () => !alive(first.row.agent_pid) && !(await all(app.db, "select id from agent_hosts")).length);
});

it("holds a permission the agent asks for while omem is away and gives it to the next one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-gap-"));
  const env = { FAKE_MODE: "gap", FAKE_GAP_FILE: join(dir, "go"), FAKE_GAP_ASK: "1" };
  const first = await startTurn(env);
  await until(() => first.seen.some((e) => e.type === "text" && e.text.includes("第一段")));
  await first.stop();
  writeFileSync(env.FAKE_GAP_FILE, "go");
  await new Promise((r) => setTimeout(r, 500));
  const app = await comeBack(first.home, first.port, env);
  const out = reply((await runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: first.runId })).reply);
  expect(out).toMatchObject({ pid: first.row.agent_pid, permission: "yes", toolError: false });
});

it("keeps the result of a turn that finished while omem was away for the next one", async () => {
  // Long enough that the service is gone before the turn is done, however slow the machine.
  const first = await startTurn({ FAKE_MODE: "thread", FAKE_DELAY: "4000" });
  await first.stop();
  await new Promise((r) => setTimeout(r, 5500));
  expect(alive(first.row.host_pid)).toBe(true);
  const app = await comeBack(first.home, first.port, { FAKE_MODE: "thread" });
  const seen: AgentEvent[] = [];
  const result = await runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: first.runId, onEvent: (e) => seen.push(e) });
  expect(JSON.parse(result.text)).toMatchObject({ session: first.row.session_id, turn: 1 });
  expect(seen.some((e) => e.type === "status" && e.text.includes("omem 不在时已经做完"))).toBe(true);
  await until(() => !alive(first.row.host_pid));
});

it("gives a held turn up when no omem comes back in time; the run then continues as after any restart", async () => {
  setHostGraceForTests(1500);
  const first = await startTurn({ FAKE_MODE: "thread", FAKE_DELAY: "60000" }, { persist: true });
  await first.stop();
  // Past the hold the host cancels the turn, stops the agent and exits.
  await until(() => !alive(first.row.host_pid) && !alive(first.row.agent_pid), 15_000);

  const app = await comeBack(first.home, first.port, { FAKE_MODE: "echo" });
  await sweepAgentHosts(app);
  expect(await all(app.db, "select id from agent_hosts")).toEqual([]);
  const r = JSON.parse((await runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: first.runId })).text) as { session: string; resumed: boolean; prompt: string };
  // Today's restart path: the same agent session in a new process, told what happened.
  expect(r.session).toBe(first.row.session_id);
  expect(r.resumed).toBe(true);
  expect(r.prompt).toContain("omem 重启打断了这次任务");
});

it("stops a host whose run ended while omem was away", async () => {
  const first = await startTurn({ FAKE_MODE: "thread", FAKE_DELAY: "60000" });
  await first.stop();
  expect(alive(first.row.host_pid)).toBe(true);
  await run(first.app.db, "update runs set status = 'cancelled' where id = ?", first.runId);
  const app = await comeBack(first.home, undefined, { FAKE_MODE: "thread" });
  await sweepAgentHosts(app);
  expect(await all(app.db, "select id from agent_hosts")).toEqual([]);
  await until(() => !alive(first.row.host_pid) && !alive(first.row.agent_pid), 15_000);
});

it("runs an ordinary turn under a host and stops it afterwards", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-host-"));
  const app: App = await omem(home, { FAKE_MODE: "thread", FAKE_DELAY: "400" });
  const server = await startServer(app, { port: 0, quiet: true });
  cleanups.push(async () => { await server.close(); app.db.close(); });
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "一轮" });
  let hostPid: number | null = null;
  const watch = setInterval(async () => { hostPid ??= (await one<HostRow>(app.db, "select * from agent_hosts where run_id = ?", r.id))?.host_pid ?? null; }, 10);
  const result = await runRole(app, { role: "coder", spaceId: "personal", task: "改退款按钮", runId: r.id });
  clearInterval(watch);
  expect(JSON.parse(result.text)).toMatchObject({ turn: 1, resumed: false });
  await until(async () => !await one(app.db, "select 1 from agent_hosts where run_id = ?", r.id));
  expect(hostPid).not.toBeNull();
  await until(() => !alive(hostPid));
});
