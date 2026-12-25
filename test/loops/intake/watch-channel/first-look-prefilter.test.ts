import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { routeWatchedMessages } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createRun, getRun, listRuns, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { firstLookRun } from "../../../../src/kernel/agent/first-look/first-look.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: App;
const chat = "oc_project";
const skipReason = "决策模型（示例模型）：不用看 0.90";
const limitReason = "今天已经处理了 1 批，到了这个关注每天的上限（1）";

beforeEach(async () => {
  app = await testApp();
  app.config.agents.roles["first-look"] = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] })];
  testLarkConfig(app).ownerOpenId = "ou_demo";
  vi.stubEnv("TZ", "Asia/Tokyo");
  const time = new Date();
  time.setHours(1, 0, 0, 0);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
});

afterEach(() => {
  syncModules({ modules: { disabled: [] } });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  app.db.close();
});

async function queuedLook({ addressed = false, capped = false } = {}) {
  const context = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: [chat], knobs: { firstLook: true, listen: "relevant", perDay: 1, reply: "none" } });
  const conversationId = context.conversationId!;
  if (capped) {
    const previous = await createRun(app, { userId: "owner", kind: "ask", title: "处理过的一批", lane: conversationId });
    await run(app.db, "update runs set status = 'done' where id = ?", previous.id);
  }
  expect(await routeWatchedMessages(app, chat, context.name, [
    { id: "om_project", time: new Date().toISOString(), sender: "小王", text: "退款按钮报错", mentions: addressed ? ["ou_demo"] : [] },
  ])).toBe(1);
  const [look] = await listRuns(app, { kind: "first-look" });
  const event = vi.fn();
  const execute = () => firstLookRun({ app, run: look, signal: new AbortController().signal, event, output: (value) => setRunOutput(app, look.id, value) });
  return { look, event, execute };
}

function decisionModel() {
  vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
  return vi.spyOn(decision, "decide").mockResolvedValue({ by: "示例模型", choice: "no", probabilities: { yes: 0.1, no: 0.9 }, confidence: 0.9 });
}

function fastModel() {
  return vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    await setRunOutput(app, input.runId!, { firstLook: { outcome: "quiet", text: "无需处理" } });
    return { text: "无需处理", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
}

function disableLark() {
  app.config.modules.disabled = ["lark"];
  syncModules(app.config);
}

it.each([
  ["旧做法", "legacy", "，这一批照常"],
  ["共用阶梯", "shared", ""],
] as const)("%s下保留飞书预筛的决定记录、运行事件和跳过结果", async (_, ladder, suffix) => {
  app.config.firstLook.ladder = ladder;
  const model = decisionModel();
  const fast = fastModel();
  const { look, event, execute } = await queuedLook();
  const skipped = { prefiltered: skipReason, skipped: `预筛：${skipReason}` };
  expect(await execute()).toEqual({ ...skipped, quiet: true });
  expect((await getRun(app, look.id)).output).toMatchObject(skipped);
  expect(event).toHaveBeenCalledWith("status", { text: `预筛：不用看（${skipReason}）${suffix}` });
  expect(await one(app.db, "select scene, taken from decisions where ref = ?", look.id)).toEqual({ scene: "watch", taken: "no" });
  expect(model).toHaveBeenCalledOnce();
  expect(fast).not.toHaveBeenCalled();
});

it("飞书预筛模型失败时仍交给快模型", async () => {
  const model = decisionModel().mockRejectedValue(new Error("模型不可用"));
  const fast = fastModel();
  const { execute } = await queuedLook();
  expect(await execute()).toMatchObject({ outcome: "quiet", stages: { prefilter: "看过，要看" } });
  expect(model).toHaveBeenCalledOnce();
  expect(fast).toHaveBeenCalledOnce();
});

it("飞书关闭时仍按每日上限跳过普通批次", async () => {
  const model = decisionModel();
  const fast = fastModel();
  const { event, execute } = await queuedLook({ capped: true });
  disableLark();
  expect(await execute()).toEqual({ prefiltered: limitReason, skipped: `预筛：${limitReason}`, quiet: true });
  expect(event).toHaveBeenCalledWith("status", { text: `预筛：不用看（${limitReason}），这一批照常` });
  expect(model).not.toHaveBeenCalled();
  expect(fast).not.toHaveBeenCalled();
});

it.each([
  { addressed: false, capped: false },
  { addressed: true, capped: true },
])("飞书关闭时直接交给快模型（addressed=$addressed，配额用完=$capped）", async (batch) => {
  const model = decisionModel();
  const fast = fastModel();
  const { execute } = await queuedLook(batch);
  disableLark();
  expect(await execute()).toMatchObject({ outcome: "quiet", stages: { prefilter: "看过，要看" } });
  expect(model).not.toHaveBeenCalled();
  expect(fast).toHaveBeenCalledOnce();
});
