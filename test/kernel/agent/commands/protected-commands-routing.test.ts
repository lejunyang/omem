import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { chooseAI } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { protectedCommandLabels, registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { backendCapabilities, prefersProtectedCommands, protectedFirst, runsProtectedCommands } from "../../../../src/kernel/agent/backends/capabilities.ts";
import { clearOutOfQuota, markOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { releaseAll, threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { protectedCommandsNote, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

const local: AgentProfile = { id: "local", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo" }, idleTimeoutMs: 20_000 };
const doubaoCli: AgentProfile = { id: "dbcli", transport: "doubao-cli", command: process.execPath, args: [resolve("test/fake-doubao-cli.ts")], env: {}, idleTimeoutMs: 20_000 };

async function setup(declared: boolean) {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [doubaoCli, local];
  app.config.agents.default = "dbcli";
  app.config.agents.fallback = [{ profile: "local" }];
  // An allowed fake candidate, so no choice falls through to the real backends of this machine.
  app.config.agents.routing.candidates = [{ profile: "local", when: "测试" }];
  if (declared) app.config.security.protectedCommands = [{ name: "shopctl", state: [], loginEnv: [] }];
  return app;
}

const statuses = (events: AgentEvent[]) => events.flatMap(e => e.type === "status" ? [e.text] : []);

it("only the local backends with omem's command gate run the protected commands", async () => {
  expect((await backendCapabilities({ transport: "acp" })).protectedCommands).toBe(true);
  expect((await backendCapabilities({ transport: "codex-cli" })).protectedCommands).toBe(true);
  expect((await backendCapabilities({ transport: "doubao-cli" })).protectedCommands).toBe(false);
  expect((await backendCapabilities({ transport: "doubao" })).protectedCommands).toBe(false);
  expect(await runsProtectedCommands({ ...local, peer: { id: "laptop", agent: "codex" } })).toBe(false);
  expect((await protectedFirst([doubaoCli, local, { ...doubaoCli, id: "dbcli2" }, { ...local, id: "local2" }])).map(p => p.id)).toEqual(["local", "local2", "dbcli", "dbcli2"]);
});

it("watching, a follow-up's turns and work handed on by such a backend prefer them, only when commands are declared", async () => {
  const app = await setup(false);
  expect(await prefersProtectedCommands(app, { classId: "watch" })).toBe(false);
  app.config.security.protectedCommands = [{ name: "shopctl", state: [], loginEnv: [] }];
  expect(await prefersProtectedCommands(app, { classId: "watch" })).toBe(true);
  expect(await prefersProtectedCommands(app, { classId: "chat", situation: true })).toBe(true);
  expect(await prefersProtectedCommands(app, { classId: "chat" })).toBe(false);
  const parent = await createRun(app, { userId: "owner", kind: "ask", title: "跟进" });
  expect(await prefersProtectedCommands(app, { classId: "agents", parentRunId: parent.id })).toBe(false);
  await run(app.db, "update runs set profile_id = 'dbcli' where id = ?", parent.id);
  expect(await prefersProtectedCommands(app, { classId: "agents", parentRunId: parent.id })).toBe(true);
  await run(app.db, "update runs set profile_id = 'local' where id = ?", parent.id);
  expect(await prefersProtectedCommands(app, { classId: "agents", parentRunId: parent.id })).toBe(false);
  app.db.close();
});

it("commands only a credential plugin declares count too, a subcommand-only name as its subcommands", async () => {
  const app = await setup(false);
  const login = async () => ({ user: "demo" });
  const drops = [
    await registerCredential("fixture", { id: "cloud", name: "云账号", login, provides: { commands: [{ name: "shopctl", state: [".shopctl"] }] } }, () => ({}), app),
    await registerCredential("fixture", { id: "remote-git", name: "代码库", login, provides: { commands: [{ name: "git", subcommand: ["push"] }, { name: "git", subcommand: ["fetch"] }] } }, () => ({}), app),
  ];
  try {
    expect(app.config.security.protectedCommands).toEqual([]);
    expect(await prefersProtectedCommands(app, { classId: "watch" })).toBe(true);
    expect(await prefersProtectedCommands(app, { classId: "chat", situation: true })).toBe(true);
    expect(protectedCommandLabels(app.config.security.protectedCommands)).toEqual(["shopctl", "git 的 push、fetch"]);
    expect(protectedCommandLabels([{ name: "git", state: [], loginEnv: [] }])).toEqual(["shopctl", "git"]);
  } finally {
    for (const drop of drops) drop();
    app.db.close();
  }
});

it("tells a backend that cannot run them to hand the work on, not to try a browser", () => {
  const handOn = protectedCommandsNote(["shopctl"], new Set(["run_agent", "search"]));
  expect(handOn).toContain("shopctl");
  expect(handOn).toContain("run_agent");
  expect(handOn).toContain("不要改用浏览器");
  const alone = protectedCommandsNote(["shopctl"], new Set(["search"]));
  expect(alone).not.toContain("run_agent");
  expect(alone).toContain("写明哪一步没查");
});

it("a watch run with protected commands declared goes to a backend that can run them before the Doubao CLI", async () => {
  const app = await setup(true);
  const runId = (await createRun(app, { userId: "owner", kind: "triage", title: "分诊" })).id;
  const events: AgentEvent[] = [];
  const r = await runRole(app, { role: "triager", spaceId: "personal", runId, task: "看一下这条消息", onEvent: e => events.push(e) });
  expect(r.profileId).toBe("local");
  expect(statuses(events).some(t => t.includes("内部命令行查不了"))).toBe(false);
  app.db.close();
}, 60_000);

it("without protected commands declared the order stays as configured", async () => {
  const app = await setup(false);
  const runId = (await createRun(app, { userId: "owner", kind: "triage", title: "分诊" })).id;
  const events: AgentEvent[] = [];
  const r = await runRole(app, { role: "triager", spaceId: "personal", runId, task: "看一下这条消息", onEvent: e => events.push(e) });
  expect(r.profileId).toBe("dbcli");
  expect(statuses(events).some(t => t.includes("内部命令行"))).toBe(false);
  app.db.close();
}, 60_000);

it("uses the Doubao CLI when no backend that can run them is available, and says so", async () => {
  const app = await setup(true);
  await markOutOfQuota(app, local, "usage limit reached, try again in 3 hours");
  const runId = (await createRun(app, { userId: "owner", kind: "triage", title: "分诊" })).id;
  const events: AgentEvent[] = [];
  const r = await runRole(app, { role: "triager", spaceId: "personal", runId, task: "看一下这条消息", onEvent: e => events.push(e) });
  expect(r.profileId).toBe("dbcli");
  expect(statuses(events)).toContainEqual(expect.stringMatching(/本次需要内部命令行，可用的后端都执行不了，改用 dbcli，它的终端执行不了，改经 omem 的工具运行/));
  app.db.close();
}, 60_000);

it("a chat run keeps the configured order even with protected commands declared", async () => {
  const app = await setup(true);
  const runId = (await createRun(app, { userId: "owner", kind: "ask", title: "问答" })).id;
  const events: AgentEvent[] = [];
  const r = await runRole(app, { role: "summarizer", spaceId: "personal", runId, task: "总结一下", onEvent: e => events.push(e) });
  // A question (class chat) outside a follow-up: nothing moves.
  expect(r.profileId).toBe("dbcli");
  app.db.close();
}, 60_000);

it("a watched group's unattended turn prefers them too, and moves off the Doubao CLI once one is back", async () => {
  const app = await setup(true);
  const local = { ...app.config.agents.profiles[1], env: { FAKE_MODE: "thread" } };
  app.config.agents.profiles[1] = local;
  const ctx = await saveContext(app, { userId: "owner", kind: "place", name: "示例商城值班群", chats: ["oc_ops"], note: "有人报线上问题时帮我查", knobs: { reply: "none", batchMinutes: 5 } });
  const conv = ctx.conversationId!;
  const turn = async (text: string) => {
    await addMessage(app, conv, "user", text, null, { speaker: "小王" });
    const m = (await threadMessages(app, conv)).at(-1)!;
    const run = await createRun(app, { userId: "owner", kind: "ask", title: text, lane: conv, input: { conversationId: conv, messageIds: [m.id] } });
    const events: { text?: string }[] = [];
    const r = await threadTurn({ app, run, signal: new AbortController().signal, event: (_, e) => events.push(e as never), output() {} }, conv, [m], "owner");
    return { profile: r.profileId, texts: events.flatMap(e => e.text ? [e.text] : []) };
  };
  try {
    expect((await turn("shop.order.api 报错了")).profile).toBe("local");
    await markOutOfQuota(app, local, "usage limit reached, try again in 3 hours");
    const spent = await turn("还是报错");
    expect(spent.profile).toBe("dbcli");
    expect(spent.texts).toContainEqual(expect.stringMatching(/可用的后端都执行不了，改用 dbcli/));
    await clearOutOfQuota(app, "local");
    const back = await turn("又来了");
    expect(back.profile).toBe("local");
    expect(back.texts.some(t => t.includes("内部命令行查不了"))).toBe(false);
  } finally { await releaseAll(); app.db.close(); }
}, 90_000);

afterEach(() => setDecisionFetchForTests(null));

it("the chooser's ranking is kept, with the backends that can run them moved ahead", async () => {
  const app = await setup(true);
  app.config.agents.default = "local";
  app.config.agents.routing = { ...app.config.agents.routing, automatic: true, candidates: [{ profile: "dbcli", when: "便宜" }], choose: { conversation: "decision", rules: "decision", tasks: "decision" } };
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  setDecisionFetchForTests((async () => new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [{ value: "keep", probability: 0.2 }, { value: "c1", probability: 0.8 }] }] }))) as unknown as typeof fetch);
  const choose = (protectedCommands: boolean) => chooseAI(app, { userId: "owner", scene: "tasks", scope: policyScope(app, "triage", "triager"), task: "看一下这条消息", who: "triager", current: local, protectedCommands });
  const plain = await choose(false);
  expect(plain?.pick?.profile).toBe("dbcli");
  const steered = await choose(true);
  expect(steered?.pick).toBeNull();
  expect(steered?.order.map(p => p.id)).toEqual(["local", "dbcli"]);
  expect(steered?.reason).toContain("能执行的后端排在前面");
  app.db.close();
});
