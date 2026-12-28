import { rm } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { __testHandlers, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import type { ChannelInstance } from "../../../../src/kernel/channels/contract.ts";
import { channelOf, registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { reportStage, startFlow } from "../../../../src/loops/flows/engine.ts";
import { queueReconcile } from "../../../../src/loops/flows/reconcile.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { onLarkSent, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { testApp, testHome } from "../../../helpers.ts";

const apps: App[] = [], undo: (() => void)[] = [];
const chatId = "oc_example_group", draft = "小王，能发一下复测记录吗？";
const owner = { actor: "owner", userId: "owner" };

afterEach(async () => {
  for (const stop of undo.splice(0)) stop();
  setLarkClient(null);
  onLarkSent(null);
  vi.restoreAllMocks();
  await new Promise(setImmediate);
  for (const app of apps.splice(0)) {
    app.db.close();
    await rm(app.home, { recursive: true, force: true });
  }
  syncModules({ modules: { disabled: [] } });
});

async function setup(disabled = false, member: boolean | null = true) {
  const app = disabled ? await testApp(await testHome({ modules: { disabled: ["lark"] } })) : await testApp();
  apps.push(app);
  const membership = vi.fn(async () => ({ code: 0, data: member === null ? {} : { is_in_chat: member } }));
  const sent = vi.fn(async (_request: { data: { receive_id: string; msg_type: string; content: string } }) => ({ code: 0, data: { message_id: "om_example" } }));
  if (!disabled) setLarkClient({ im: { chatMembers: { isInChat: membership }, message: { create: sent } } });
  const item = await upsertItem(app, undefined, { title: "项目 A 缺陷" }, "user");
  await startFlow(app, item.id, { stages: [{ id: "verify", name: "复测", by: "wait", fixed: false }] }, owner);
  const source = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${chatId}`, title: "示例群", lines: ["[小王] 待补复测"] });
  await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], "owner");
  await reportStage(app, item.id, "verify", { state: "blocked", waitingOn: "小王", note: "没有复测结果" }, owner);
  return { app, item, membership, sent };
}

function instance() {
  const chat = vi.fn<NonNullable<ChannelInstance["chat"]>>(async () => ({ name: "示例群", kind: "group" }));
  const send = vi.fn<ChannelInstance["send"]>(async to => ({ channel: to.channel, chatId: to.chatId, messageId: "om_example" }));
  const inst: ChannelInstance = { id: "lark", provider: "lark", label: "演示渠道", maxLength: 18000,
    caps: { members: true }, notice: false, direct: () => null, send, chat };
  return { inst, send, chat };
}

async function reconcile(app: App, itemId: string) {
  const queued = (await queueReconcile(app, itemId, new Date(Date.now() + 8 * 3600_000)))!;
  vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, req) => {
    expect(req.role).toBe("flow-reconcile");
    const ctx: ToolContext = { app, spaceId: "personal", tools: null, actor: "agent", role: "flow-reconcile",
      runId: queued.id, spaces: ["personal"], userId: "owner" };
    expect((await callTool(ctx, "submit_flow_reconcile", { item: itemId, summary: "需要补充复测记录",
      steps: [{ kind: "owner", why_owner: "需要本人确认能否催收", stage: "verify", action: "请发复测记录", person: "小王", draft, chat: chatId }] })).isError).not.toBe(true);
    return { text: "已核对", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } };
  });
  await run(app.db, "update runs set status='running' where id=?", queued.id);
  await __testHandlers.get("flow-reconcile")!({ app, run: await getRun(app, queued.id), signal: new AbortController().signal, event: () => {}, output: () => {} });
  await run(app.db, "update runs set status='done' where id=?", queued.id);
  return { queued, card: (await listAsks(app)).find(ask => ask.status === "pending")! };
}

it.each([true, false, null] as const)("核对进展时保留成员查询三态，机器人在群=%s", async member => {
  const { app, item, membership } = await setup(false, member);
  const { inst, send, chat } = instance();
  undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  const { card } = await reconcile(app, item.id);
  expect(membership).toHaveBeenCalledExactlyOnceWith({ path: { chat_id: chatId } });
  expect(chat).not.toHaveBeenCalled();
  expect(card.options.some(option => option.label === "把草稿发到群里")).toBe(member === true);
  if (member === false) expect(card.question).toContain("机器人不在这个群，发不了");
  if (member === null) expect(card.question).toContain("未能确认机器人在群里");
  expect(send).not.toHaveBeenCalled();
  expect((await getStage(app, item.id, "verify")).state).toBe("blocked");
});

it("批准群草稿保留纯文本消息，绕过实例且只发送一次", async () => {
  const { app, item, sent } = await setup();
  const delivered = vi.fn();
  onLarkSent(delivered);
  const { inst, send } = instance();
  undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  const { queued, card } = await reconcile(app, item.id);
  const choice = card.options.findIndex(option => option.label === "把草稿发到群里");
  expect(choice).toBeGreaterThanOrEqual(0);
  await answerAsk(app, card.id, { by: "owner", choice });
  expect(sent).toHaveBeenCalledExactlyOnceWith({ params: { receive_id_type: "chat_id" },
    data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: draft }) } });
  expect(send).not.toHaveBeenCalled();
  expect(delivered).toHaveBeenCalledExactlyOnceWith({ messageId: "om_example", chatId, runId: queued.id,
    conversationId: null, purpose: "answer", bot: "main" });
  await expect(answerAsk(app, card.id, { by: "owner", choice })).rejects.toThrow();
  expect(sent).toHaveBeenCalledTimes(1);
  expect((await getStage(app, item.id, "verify")).state).toBe("blocked");
});

it("成员查询失败时保留草稿并提示无法确认", async () => {
  const { app, item, membership } = await setup();
  membership.mockRejectedValueOnce(new Error("查询失败"));
  const { inst, send } = instance();
  undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  const { card } = await reconcile(app, item.id);
  expect(card.question).toContain("未能确认机器人在群里");
  expect(card.options.some(option => option.label === "把草稿发到群里")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("关闭飞书后照常核对进展，草稿留在原阶段卡片供本人处理", async () => {
  const { app, item } = await setup(true);
  expect(channelOf(app, "lark")).toBeNull();
  const { queued, card } = await reconcile(app, item.id);
  expect((await getRun(app, queued.id)).output.reconcileResult).toMatchObject({ summary: "需要补充复测记录" });
  expect(card.question).toContain(draft);
  expect(card.options.some(option => option.label === "把草稿发到群里")).toBe(false);
  expect((await getStage(app, item.id, "verify")).state).toBe("blocked");
});

it("批准前机器人已断开时报告发送失败，不记录草稿已发送", async () => {
  const { app, item, sent } = await setup();
  const { inst, send } = instance();
  const stop = registerChannel(app, larkChannelInstance(app, "main"));
  undo.push(stop);
  const { card } = await reconcile(app, item.id);
  stop();
  setLarkClient(null);
  const choice = card.options.findIndex(option => option.label === "把草稿发到群里");
  await expect(answerAsk(app, card.id, { by: "owner", choice })).rejects.toThrow("飞书机器人未连接");
  expect(send).not.toHaveBeenCalled();
  expect(sent).not.toHaveBeenCalled();
  expect(await one(app.db, "select 1 from item_changes where item_id=? and summary='本人已发送解除阻塞的草稿'", item.id)).toBeUndefined();
});
