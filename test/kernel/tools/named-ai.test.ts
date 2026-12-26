import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import type { Execution } from "../../../src/kernel/agent/execution.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, listRuns, runEvents } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, findThread } from "../../../src/kernel/agent/session/threads.ts";
import { saysAI } from "../../../src/kernel/tools/named-ai.ts";
import { ruleAI } from "../../../src/loops/rules/actions.ts";
import { getRule, saveRule } from "../../../src/loops/rules/store.ts";
import { resolve } from "node:path";
import { testApp } from "../../helpers.ts";
import { run } from "../../../src/core/db.ts";

let app: App, conversation: string;
beforeEach(async () => {
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  for (const [id, model] of [["team", "flash"], ["mybot", "gpt-6.1-sol"], ["other", "gpt-6.1-sol"]]) app.config.agents.profiles.push(agentProfileSchema.parse({
    id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" }, model }));
  app.config.agents.policy = policySchema.parse({ classes: { agents: { use: ["ai:team"], order: "fixed", strict: true } } });
  conversation = (await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" })).id;
});
afterEach(() => app.db.close());

const pick: Execution = { profile: "mybot", source: "user", reason: "本人要求" };
/** 本人（或别人）说了几句，最后一句开始这一轮。 */
const turn = async (texts: string[], meta: Record<string, unknown> = {}) => {
  const ids = await seqMap(texts, text => addMessage(app, conversation, "user", text, null, meta));
  return createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: texts.at(-1)!, input: { conversationId: conversation, messageIds: [ids.at(-1)!], userId: "owner" } });
};
const call = (runId: string, tool: string, args: Record<string, unknown>) =>
  callTool({ userId: "owner", app, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" }, tool, args);
const handed = async (runId: string) => (await listRuns(app, { parentId: runId })).at(-1)?.input.execution as Execution | undefined;

it("认得出后端、模型的说法，不把长单词里的一段当成点名", async () => {
  const says = (text: string, model?: string) => saysAI(app, text, { profile: "mybot", model });
  expect(await says("用mybot跑这个规则")).toBe(true);
  expect(await says("MyBot 吧")).toBe(true);
  expect(await says("看看 mybots 的日志")).toBe(false);
  expect(await says("换成 6.1 sol", "gpt-6.1-sol")).toBe(true);
  expect(await says("solution 写完了吗", "gpt-6.1-sol")).toBe(false);
  expect(await says("用 gpt 就行", "gpt-6.1-sol")).toBe(false);
});

it("本人在会话里点了名，交办越过名单照用，运行里写明越过了哪条；没点过的、助手自己选的不行", async () => {
  const silent = await turn(["把周报跑出来"]);
  const refused = await call(silent.id, "run_agent", { name: "assistant", task: "写周报", execution: pick });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("只用 ai:team");
  expect(refused.text).toContain("亲口点了");
  expect((await call(silent.id, "run_agent", { name: "assistant", task: "写周报", execution: { ...pick, named: true } })).isError).toBe(true);

  // 前面点过名，这一轮只说再试：算数。
  const named = await turn(["用 mybot 跑周报", "再试一次"]);
  expect((await call(named.id, "run_agent", { name: "assistant", task: "写周报", execution: { ...pick, source: "auto" } })).isError).toBe(true);
  expect((await call(named.id, "run_agent", { name: "assistant", task: "写周报", execution: pick })).isError).toBe(false);
  expect(await handed(named.id)).toEqual({ ...pick, named: true });
  const child = (await listRuns(app, { parentId: named.id })).at(-1)!;
  const r = await runRole(app, { role: "assistant", runId: child.id, spaceId: "personal", userId: "owner", task: "写周报", execution: child.input.execution as Execution, requiredTools: [] });
  expect(r.ai.profile).toBe("mybot");
  expect((await runEvents(app, child.id)).map(e => String((e.data as { text?: string }).text ?? "")).join("\n")).toContain("越过了「主动调查与交办 只用 ai:team」");
  // 点的是这一个，别的名单外的 AI 仍然不行。
  expect((await call(named.id, "run_agent", { name: "assistant", task: "写周报", execution: { ...pick, profile: "other" } })).isError).toBe(true);
}, 60_000);

it.each([true, false])("自动协调只沿用自己这项工作上一轮经核实的选择，按话题继续 %s", async (topic) => {
  const start = await turn(["用 mybot 继续调查"]);
  const execution = { ...pick, model: "gpt-6.1-sol", effort: "high" };
  const first = await call(start.id, "run_agent", { own_topic: true, name: "assistant", task: "先检查", execution });
  expect(first.isError, first.text).toBe(false);
  const [worker] = await listRuns(app, { parentId: start.id });
  const coordinate = async (workId: string) => createRun(app, { kind: "ask", title: "交回报告", userId: "owner", parentId: start.id, spaceId: "personal",
    input: { userId: "owner", conversationId: worker.input.threadId, coordinate: { workId, sourceRunIds: [worker.id] } } });
  const args = topic ? { own_topic: true, name: "assistant", task: "再检查" } : { work_id: start.id, task: "再检查" };
  const bad = await coordinate("unrelated");
  expect((await call(bad.id, "run_agent", { ...args, execution: { ...execution, named: true } })).isError).toBe(true);
  const next = await coordinate(start.id);
  expect((await call(next.id, "run_agent", { ...args, execution: { ...execution, profile: "other", named: true } })).isError).toBe(true);
  const accepted = await call(next.id, "run_agent", { ...args, execution: topic ? { ...pick } : { ...pick, profile: "team", source: "auto" } });
  expect(accepted.isError, accepted.text).toBe(false);
  const continued = (await listRuns(app, { parentId: start.id })).find(r => r.kind === "agent" && r.id !== worker.id)!;
  expect(continued.input.execution).toEqual({ ...execution, named: true });
});

it("群里别人说的、唤醒带来的话不算本人点名", async () => {
  for (const meta of [{ speaker: { id: "ou_x", name: "小王" } }, { wake: true }]) {
    const r = await turn(["用 mybot 跑周报"], meta);
    expect((await call(r.id, "run_agent", { name: "assistant", task: "写周报", execution: pick })).isError, JSON.stringify(meta)).toBe(true);
  }
});

it("换正在跑的 AI 同样认点名；会话之后也按点名的用", async () => {
  app.config.agents.policy = policySchema.parse({ classes: { agents: { use: ["ai:team"], order: "fixed" }, chat: { use: ["ai:team"], order: "fixed" } } });
  const work = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "周报", input: { spec: "assistant", conversationId: conversation } });
  expect((await call((await turn(["太慢了"])).id, "switch_run_ai", { run_id: work.id, execution: pick })).isError).toBe(true);
  const asked = await turn(["太慢了，换 mybot"]);
  expect((await call(asked.id, "switch_run_ai", { run_id: work.id, execution: pick })).isError).toBe(false);
  expect((await getRun(app, work.id)).input.execution).toEqual({ ...pick, named: true });
  await run(app.db, "update runs set status='failed' where id=?", asked.id);
  expect((await call(asked.id, "switch_run_ai", { run_id: asked.id, execution: pick })).isError).toBe(false);
  expect((await findThread(app, conversation))!.settings).toMatchObject({ profile: "mybot", ownerNamedAi: true });
});

it("写 Wiki、评审这些交办的 AI 一样认点名", async () => {
  app.config.agents.policy = policySchema.parse({ classes: Object.fromEntries(["agents", "writing"].map(id => [id, { use: ["ai:team"], order: "fixed", strict: true }])) });
  const wiki = (r: { id: string }) => call(r.id, "generate_wiki", { space: "personal", execution: pick });
  expect((await wiki(await turn(["把这个空间写成 Wiki"]))).text).toContain("只用 ai:team");
  expect((await wiki(await turn(["把这个空间写成 Wiki，用 mybot"]))).isError).toBe(false);
  expect((await listRuns(app, { kind: "wiki-plan" }))[0].input.ai).toEqual({ ...pick, named: true });
});

it("规则指定的 AI：本人在规则页选的、在对话里点了名让助手改的都照用；助手自己写进去的仍按名单", async () => {
  app.config.agents.policy.classes.scheduled = app.config.agents.policy.classes.agents;
  const rule = { name: "周报", description: "每周五写周报", trigger: { event: "schedule", cron: "0 15 * * 5" }, judge: "code",
    actions: [{ type: "agent", spec: "assistant", task: "写周报", ai: { profile: "mybot" } }] };
  const ai = async (id: string) => { const r = await getRule(app, id), a = r.actions[0]; return a.type === "agent" ? ruleAI(r, a).execution : undefined; };
  // 自称点过名没有用。
  const claimed = { ...rule, actions: [{ ...rule.actions[0], aiNamed: true }] };
  await expect(() => saveRule(app, claimed as never, "agent", "owner")).rejects.toThrow("只用 ai:team");
  await expect(() => saveRule(app, rule as never, "agent", "owner", { namedAi: () => false })).rejects.toThrow("只用 ai:team");
  const byChat = await saveRule(app, rule as never, "agent", "owner", { namedAi: a => a.profile === "mybot" });
  expect(await ai(byChat.id)).toMatchObject({ profile: "mybot", source: "user", named: true });
  // 助手以后改别的，AI 没换就留着；换成另一个要重新点名。
  expect((await saveRule(app, { ...byChat, description: "改了说明" } as never, "agent", "owner")).actions[0]).toMatchObject({ aiNamed: true });
  await expect(() => saveRule(app, { ...byChat, actions: [{ ...byChat.actions[0], ai: { profile: "other" } }] } as never, "agent", "owner")).rejects.toThrow("只用 ai:team");
  const byPage = await saveRule(app, rule as never, "user", "owner");
  expect(await ai(byPage.id)).toMatchObject({ named: true });
  // 不指定 AI 就没有这个标记。
  expect((await saveRule(app, { ...byPage, actions: [{ type: "agent", spec: "assistant", task: "写周报" }] } as never, "user", "owner")).actions[0]).not.toHaveProperty("aiNamed", true);
});
