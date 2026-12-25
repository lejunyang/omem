import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run, dbLater } from "../../../../src/core/db.ts";
import * as acp from "../../../../src/kernel/agent/acp/acp.ts";
import type { AcpHandle } from "../../../../src/kernel/agent/acp/types.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { addRunEvent, createRun, getRun, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { SandboxStartError } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { releaseAll, threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { testApp } from "../../../helpers.ts";

/** Which backend each attempt went to, in the order they were started. */
let app: App, tried: string[], failures: Error[];
const attempt = (id: string) => {
  tried.push(id);
  const failure = failures.shift();
  if (failure) throw failure;
};
const broken = () => new SandboxStartError("挂载点刚被删掉");
const paused = () => Object.assign(broken(), { paused: true });

beforeEach(async () => {
  app = await testApp();
  Object.assign(app, { baseUrl: "http://127.0.0.1:1" });
  tried = [];
  app.config.agents.restartHold.enabled = false;
  app.config.agents.ownSandbox.mode = "off";
  app.config.agents.routing.automatic = false;
  app.config.embeddings.provider = "none";
  app.config.agents.profiles = [["first", "acp"], ["second", "acp"], ["cli", "codex-cli"]].map(([id, transport]) =>
    agentProfileSchema.parse({ id, transport, command: process.execPath }));
  app.config.agents.fallback = [{ profile: "second" }];
  vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) => {
    attempt(profile.id);
    return { text: "演示回答。", agent: profile.id, stopReason: "end_turn" };
  });
  vi.spyOn(acp, "openAcp").mockImplementation(async profile => {
    attempt(profile.id);
    let alive = true;
    return { sessionId: "demo", agent: profile.id, resumed: false, system: false, alive: () => alive, close: () => { alive = false; },
      discard: async () => {}, steer: async () => "unsupported", prompt: async () => ({ text: "演示回答。", agent: profile.id, stopReason: "end_turn" }) } as AcpHandle;
  });
});
afterEach(async () => {
  await releaseAll();
  vi.restoreAllMocks();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function task(profileId: string) {
  const { id } = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} });
  await runRole(app, { role: "assistant", userId: "owner", spaceId: "personal", runId: id, task: "核对说明", profileId, onEvent: e => dbLater(() => addRunEvent(app, id, e.type, e)) });
  return id;
}
async function conversation(profileId: string) {
  app.config.agents.default = profileId;
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", title: "示例" });
  await addMessage(app, thread.id, "user", "核对说明", null, { userId: "owner" });
  const { id } = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", lane: thread.id, input: { conversationId: thread.id } });
  await run(app.db, "update runs set status = 'running', started_at = ? where id = ?", new Date().toISOString(), id);
  await threadTurn({ app, run: await getRun(app, id), signal: new AbortController().signal,
    event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: data => setRunOutput(app, id, data) }, thread.id, await threadMessages(app, thread.id, { limit: 5 }), "owner");
  return id;
}
const said = async (id: string) => (await runEvents(app, id)).some(e => (e.data as { text?: string }).text === "沙箱没有启动成功（挂载点刚被删掉），重新准备挂载再试一次");

it.each([["后台运行", task, "first"], ["对话", conversation, "first"], ["命令行后端的对话", conversation, "cli"]] as const)("%s：沙箱没启动成功，同一后端再试一次；又失败或已暂停就换后端", async (_name, start, backend) => {
  failures = [broken()];
  expect(await said(await start(backend))).toBe(true);
  expect(tried).toEqual([backend, backend]);
  tried = [];
  failures = [broken(), broken()];
  await start(backend);
  expect(tried).toEqual([backend, backend, "second"]);
  tried = [];
  failures = [paused()];
  expect(await said(await start(backend))).toBe(false);
  expect(tried).toEqual([backend, "second"]);
});
