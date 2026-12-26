import { afterEach, expect, it } from "vitest";
import { createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { all, dbBackend } from "../../../../../src/core/db.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { recordInteraction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { resumeExecution, validateExecution, type Execution } from "../../../../../src/kernel/agent/execution.ts";
import { saveProbe } from "../../../../../src/loops/improve/probe.ts";
import { ruleAI } from "../../../../../src/loops/rules/actions.ts";
import { saveRule, type RuleSaveInput } from "../../../../../src/loops/rules/store.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

const oldExecution: Execution = { profile: "first", model: "old-model", effort: "high", source: "user", reason: "规则「旧规则」指定" };
const replyAt = { chatId: "oc_ops", messageId: "om_request", inThread: true };
async function fixture() {
  const app = await testApp(); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.agents.profiles.push({ id: "first", name: "first", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000, model: "current-model" });
  await saveProbe(app, "first", { at: new Date().toISOString(), agent: "first", models: ["current-model"], efforts: [], effortsByModel: { "current-model": [] } });
  return app;
}
async function currentRule(app: Awaited<ReturnType<typeof fixture>>, actions: RuleSaveInput["actions"] = [{ type: "agent", spec: "assistant", reply: "auto", task: "核对当前状态，再按选择办理" }]) {
  return saveRule(app, { name: "当前规则", description: "收到请求后核验并确认", enabled: false, trigger: { event: "message" }, judge: "code", conditions: { field: "message.text", op: "contains", value: "核验" }, actions }, "user", "owner");
}
async function click(app: Awaited<ReturnType<typeof fixture>>, input: Record<string, unknown>) {
  const first = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "核验", input: { spec: "assistant", task: "旧任务：只用 first/old-model/high", replyAt, triggers: [{ messageId: "om_request" }], moreTriggers: 1, resumeSessionId: "old-session", ...input }, lane: "rule:ops" });
  await recordInteraction(app, { messageId: "om_card", chatId: "oc_ops", conversationId: null, runId: first.id, purpose: "agent", allowed: ["ou_owner"], payload: {} });
  const response = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card", open_chat_id: "oc_ops" }, action: { tag: "button", value: { choice: "通过" } } });
  expect(response.toast.content).toContain("接着处理");
  const runs = await all<{ id: string }>(app.db, "select id from runs where json_extract(input, '$.resumeFromRun') = ?", first.id);
  expect(runs).toHaveLength(1);
  const next = await getRun(app, runs[0].id);
  expect(next.input).toMatchObject({ replyAt, resumeFromRun: first.id });
  expect(next.lane).toBe(first.lane);
  for (const key of ["triggers", "moreTriggers", "resumeSessionId"]) expect(next.input[key]).toBeUndefined();
  expect(next.status).toBe("queued");
  expect(String(next.input.task)).toContain(`会话接不上时用 read_run 读运行 ${first.id}`);
  return next;
}

it("uses a rule's current action without AI instead of the old execution and task requirements", async () => {
  const app = await fixture(), rule = await currentRule(app);
  const next = await click(app, { rule: { id: rule.id, name: "旧规则" }, execution: oldExecution, fullAccess: true });
  expect(Object.hasOwn(next.input, "execution")).toBe(false);
  expect(next.input).toMatchObject({ rule: { id: rule.id } });
  expect(Object.hasOwn(next.input, "fullAccess")).toBe(false);
  const task = String(next.input.task);
  expect(task).toContain(`本人的规则：${rule.description}`);
  expect(task).toContain("# 要你做的\n\n核对当前状态，再按选择办理");
  expect(task).toContain("历史任务里的旧规则要求和 AI 指定已作废");
  expect(task.indexOf(rule.description)).toBeLessThan(task.indexOf("旧任务："));
});

it("uses the matching current AI and keeps its field order when the rule is unchanged", async () => {
  const app = await fixture(), rule = await currentRule(app, [
    { type: "agent", spec: "assistant", reply: "silent", task: "静默任务" },
    { type: "agent", spec: "assistant", reply: "auto", ai: { profile: "first", model: "current-model" }, fullAccess: true, task: "当前动作" },
  ]);
  const action = rule.actions[1];
  if (action.type !== "agent") throw new Error("expected agent action");
  const expected = ruleAI(rule, action).execution;
  const next = await click(app, { rule: { id: rule.id }, execution: oldExecution });
  expect(next.input.execution).toEqual(expected);
  expect(next.input.fullAccess).toBeUndefined();
  const again = await click(app, { rule: { id: rule.id }, execution: expected, task: next.input.task });
  expect(again.input.execution).toEqual(expected);
  // SQLite keeps the text as written; PostgreSQL's jsonb orders object keys its own way, and resuming
  // compares executions by value (sameJson), so only SQLite checks the field order.
  if (dbBackend(app.db) === "sqlite") expect(JSON.stringify(again.input.execution)).toBe(JSON.stringify(expected));
});

it("keeps full access only while the current action still grants it", async () => {
  const app = await fixture(), rule = await currentRule(app, [{ type: "agent", spec: "assistant", reply: "auto", fullAccess: true, task: "当前动作" }]);
  const kept = await click(app, { rule: { id: rule.id }, fullAccess: true });
  expect(kept.input.fullAccess).toBe(true);
  const gone = await click(app, { rule: { id: "deleted-rule" }, fullAccess: true });
  expect(Object.hasOwn(gone.input, "fullAccess")).toBe(false);
  const owner = await click(app, { fullAccess: true });
  expect(owner.input.fullAccess).toBe(true);
});

it("matches silent actions and the original profile of a rule handoff", async () => {
  const app = await fixture(), rule = await currentRule(app, [
    { type: "agent", spec: "assistant", reply: "auto", ai: "first", task: "普通任务" },
    { type: "agent", spec: "assistant", reply: "silent", task: "现行静默任务" },
  ]);
  const next = await click(app, { spec: "specialist", handoff: { from: "assistant", runId: "parent-run" }, rule: { id: rule.id }, silent: replyAt, execution: oldExecution, task: "接手任务\n\n# 规则交给 assistant 的原始任务\n旧背景" });
  expect(next.input.execution).toBeUndefined();
  expect(next.input.handoff).toMatchObject({ from: "assistant" });
  expect(String(next.input.task)).toContain("现行静默任务");
  expect(String(next.input.task)).toContain("接手任务");
});

it("drops the old execution when the rule was deleted or no longer has the matching action", async () => {
  const app = await fixture(), rule = await currentRule(app, [{ type: "notify" }]);
  for (const id of ["deleted-rule", rule.id]) {
    const next = await click(app, { rule: { id }, execution: oldExecution });
    expect(Object.hasOwn(next.input, "execution")).toBe(false);
    expect(String(next.input.task)).toContain("旧任务：");
  }
});

it("keeps a non-rule owner's available model and effort exactly as recorded", async () => {
  const app = await fixture();
  await saveProbe(app, "first", { at: new Date().toISOString(), agent: "first", models: ["current-model"], efforts: ["high"], effortsByModel: { "current-model": ["high"] } });
  const execution = { ...oldExecution, model: "current-model", reason: "本人在对话里指定" };
  const next = await click(app, { execution });
  expect(next.input.execution).toEqual(execution);
  expect(await validateExecution(app, next.input.execution as Execution, "owner")).toEqual(execution);
});

it("drops an unavailable model and effort on continuation and records why instead of failing validation", async () => {
  const app = await fixture(), next = await click(app, { execution: { ...oldExecution, reason: "本人在对话里指定" } });
  expect(next.input.execution).toEqual({ profile: "first", source: "user", reason: "本人在对话里指定" });
  await expect((() => validateExecution(app, next.input.execution as Execution, "owner"))()).resolves.not.toThrow();
  const events = await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'status'", next.id);
  expect(events).toHaveLength(1);
  expect(JSON.parse(events[0].data).text).toContain("原指定模型 old-model 已不在 first 的检测结果中");
  await expect(() => validateExecution(app, oldExecution, "owner")).rejects.toThrow(/检测结果/);
});

it("also drops a current rule model removed after the rule was saved", async () => {
  const app = await fixture(), rule = await currentRule(app, [{ type: "agent", spec: "assistant", reply: "auto", ai: { profile: "first", model: "current-model" } }]);
  await saveProbe(app, "first", { at: new Date().toISOString(), agent: "first", models: ["new-model"], efforts: [] });
  const next = await click(app, { rule: { id: rule.id }, execution: oldExecution });
  expect(next.input.execution).toEqual({ profile: "first", source: "user", reason: "规则「当前规则」指定", named: true });
  await expect((() => validateExecution(app, next.input.execution as Execution, "owner"))()).resolves.not.toThrow();
});

it("does not treat an empty detection result or a missing backend as a removed model", async () => {
  const app = await fixture();
  await saveProbe(app, "first", { at: new Date().toISOString(), agent: "first", models: [], efforts: [] });
  expect(await resumeExecution(app, oldExecution, "owner")).toEqual({ execution: oldExecution });
  const missing = { ...oldExecution, profile: "missing" };
  expect(await resumeExecution(app, missing, "owner")).toEqual({ execution: missing });
  await expect(() => validateExecution(app, missing, "owner")).rejects.toThrow(/后端.*不可用/);
});

it("a card a rule's agent posted outside any conversation starts that agent again with the click, however late", async () => {
  const app = await testApp(); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  const replyAt = { chatId: "oc_ops", messageId: "om_request", inThread: true };
  const first = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "核验", input: { spec: "assistant", task: "核验这位员工号并请本人确认", replyAt, rule: { id: "rule1", name: "未过审核验" }, triggers: [{ messageId: "om_request" }] } });
  await recordInteraction(app, { messageId: "om_card", chatId: "oc_ops", conversationId: null, runId: first.id, purpose: "agent", allowed: ["ou_owner"], payload: {} });
  const r = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card", open_chat_id: "oc_ops" }, action: { tag: "button", value: { choice: "通过" } } });
  expect(r.toast.content).toContain("接着处理");
  const runs = await all<{ id: string }>(app.db, "select id from runs where id != ? and kind = 'agent'", first.id);
  expect(runs).toHaveLength(1);
  const next = await getRun(app, runs[0].id);
  expect(next.input).toMatchObject({ spec: "assistant", replyAt, resumeFromRun: first.id, rule: { id: "rule1" } });
  expect(next.input.triggers).toBeUndefined();
  expect(String(next.input.task)).toContain("om_card");
  expect(String(next.input.task)).toContain("核验这位员工号");
});
