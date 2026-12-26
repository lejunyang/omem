import { rm } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { __testHandlers, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { reportStage, startFlow } from "../../../../src/loops/flows/engine.ts";
import { queueReconcile } from "../../../../src/loops/flows/reconcile.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { deliverLark, onLarkSent, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [], undo: (() => void)[] = [];
const chatId = "oc_example_group", draft = "小王，能发一下复测记录吗？依据见 [记录](src:s_demo#L1-L2)";
afterEach(async () => {
  for (const stop of undo.splice(0)) stop();
  setLarkClient(null);
  onLarkSent(null);
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  await new Promise(setImmediate);
  for (const app of apps.splice(0)) { app.db.close(); await rm(app.home, { recursive: true, force: true }); }
});

async function blockedCard(instance: boolean) {
  const app = await testApp();
  apps.push(app);
  const create = vi.fn(async (_req: unknown) => ({ code: 0, data: { message_id: "om_example", chat_id: chatId } }));
  setLarkClient({ im: { chatMembers: { isInChat: async () => ({ code: 0, data: { is_in_chat: true } }) }, message: { create } } });
  const stop = registerChannel(app, larkChannelInstance(app, "main"));
  undo.push(stop);
  const owner = { actor: "owner", userId: "owner" };
  const item = await upsertItem(app, undefined, { title: "项目 A 缺陷" }, "user");
  await startFlow(app, item.id, { stages: [{ id: "verify", name: "复测", by: "wait", fixed: false }] }, owner);
  const source = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${chatId}`, title: "示例群", lines: ["[小王] 待补复测"] });
  await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], "owner");
  await reportStage(app, item.id, "verify", { state: "blocked", waitingOn: "小王", note: "没有复测结果" }, owner);
  const queued = (await queueReconcile(app, item.id, new Date(Date.now() + 8 * 3600_000)))!;
  vi.spyOn(runner, "runRole").mockImplementationOnce(async () => {
    const ctx: ToolContext = { app, spaceId: "personal", tools: null, actor: "agent", role: "flow-reconcile", runId: queued.id, spaces: ["personal"], userId: "owner" };
    expect((await callTool(ctx, "submit_flow_reconcile", { item: item.id, summary: "需要补充复测记录",
      steps: [{ kind: "owner", why_owner: "需要本人确认能否催收", stage: "verify", action: "请发复测记录", person: "小王", draft, chat: chatId }] })).isError).not.toBe(true);
    return { text: "已核对", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } };
  });
  await run(app.db, "update runs set status='running' where id=?", queued.id);
  await __testHandlers.get("flow-reconcile")!({ app, run: await getRun(app, queued.id), signal: new AbortController().signal, event: () => {}, output: () => {} });
  await run(app.db, "update runs set status='done' where id=?", queued.id);
  if (!instance) stop();
  const card = (await listAsks(app)).find(ask => ask.status === "pending")!;
  return { app, card, create, choice: card.options.findIndex(option => option.label === "把草稿发到群里"), runId: queued.id };
}

it("把草稿发到群里：经实例发出的飞书请求和投递回执与原来的 deliverLark 相同", async () => {
  const { app, card, create, choice, runId } = await blockedCard(true);
  const receipts: unknown[] = [];
  onLarkSent(r => { receipts.push(r); });
  await answerAsk(app, card.id, { by: "owner", choice });
  const now = { requests: create.mock.calls.map(c => c[0]), receipts: receipts.splice(0) };
  create.mockClear();
  // What reconcile.ts called before the change, with the same inputs.
  await deliverLark({ chatId, runId: card.runId, bot: "main" }, { text: draft });
  expect(now).toEqual({ requests: create.mock.calls.map(c => c[0]), receipts });
  expect(now.requests).toEqual([{ params: { receive_id_type: "chat_id" }, data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: draft }) } }]);
  expect(card.runId).toBe(runId);
});

it("机器人没有实例时，批准草稿报的错和原来 deliverLark 没连上时相同", async () => {
  const { app, card, create, choice } = await blockedCard(false);
  setLarkClient(null);
  const before = await deliverLark({ chatId, runId: card.runId, bot: "main" }, { text: draft }).then(() => null, (e: Error & { status?: number }) => ({ message: e.message, status: e.status }));
  await expect(answerAsk(app, card.id, { by: "owner", choice })).rejects.toMatchObject(before!);
  expect(before).toEqual({ message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 });
  expect(create).not.toHaveBeenCalled();
});

it("开着飞书时出的卡，关掉飞书后再批准草稿：报的错和原来 deliverLark 没连上时相同", async () => {
  const { app, card, create, choice } = await blockedCard(false);
  setLarkClient(null);
  syncModules({ modules: { disabled: ["lark"] } });
  const before = await deliverLark({ chatId, runId: card.runId, bot: "main" }, { text: draft }).then(() => null, (e: Error & { status?: number }) => ({ message: e.message, status: e.status }));
  await expect(answerAsk(app, card.id, { by: "owner", choice })).rejects.toMatchObject(before!);
  expect(before).toEqual({ message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 });
  expect(create).not.toHaveBeenCalled();
});
