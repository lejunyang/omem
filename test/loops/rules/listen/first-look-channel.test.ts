import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { deliverFirst, deliverDeep, type CardPayload, type FirstLookInput } from "../../../../src/kernel/agent/first-look/first-look.ts";
import { firstLookChannel } from "../../../../src/kernel/agent/first-look/first-look-channel.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import "../../../../src/adapters/channels/lark/hooks/rules-cards.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let calls: unknown[];
const input: FirstLookInput = { source: "rule", userId: "owner", brief: "核对导出", probes: [], to: "ephemeral", direct: true,
  chat: { id: "oc_example", name: "项目 A", kind: "group" }, messages: [{ id: "om_question", text: "导出失败", sender: "小王", at: "2026-12-14T11:00:00Z" }] };
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(input.messages[0].at));
  app = await testApp(); app.config.timezone = "Asia/Shanghai"; testLarkConfig(app).ownerOpenId = "ou_owner"; calls = [];
  const send = async (args: unknown) => { calls.push(args); throw new Error("不应发送"); };
  setLarkClient({ request: send, im: { message: { create: send, reply: send, patch: send } } });
});
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); setLarkClient(null); syncModules({}); app.db.close(); await new Promise<void>(r => setImmediate(r)); });
function disable() { app.config.modules.disabled = ["lark"]; syncModules(app.config); expect(firstLookChannel()).toBeUndefined(); }
async function noWrites() {
  expect(calls).toEqual([]);
  expect(await all(app.db, "select id from card_interactions")).toEqual([]);
  expect(await all(app.db, "select id from asks")).toEqual([]);
  expect(await all(app.db, "select id from notifications")).toEqual([]);
}
it.each(["chat", "ephemeral", "dm"] as const)("飞书关闭时第一条 %s 不发、不记交互、不抛错", async to => {
  const data = { ...input, to };
  const look = await createRun(app, { userId: "owner", kind: "first-look", title: "核对导出", input: data }); disable();
  const d = await deliverFirst(app, look, data, data.messages, { outcome: "answered", text: "模板需要更新。", by: "model" });
  expect(d).toMatchObject({ to: "none", messageId: null, interactionId: null });
  expect(d.why).toEqual(["没有发出去：飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务"]);
  await noWrites();
});
it.each(["模板需要更新。", null])("飞书关闭时深查结果直接跳过：%s", async answer => {
  const look = await createRun(app, { userId: "owner", kind: "first-look", title: "核对导出", input });
  await setRunOutput(app, look.id, { delivered: { to: "ephemeral", replyTo: "om_question", messageId: "om_old", interactionId: "old-interaction" } });
  const deep = await createRun(app, { userId: "owner", kind: "agent", title: "深查", input: { firstLook: { runId: look.id } } }); disable();
  await expect(deliverDeep(app, deep, answer)).resolves.toBeUndefined();
  expect((await getRun(app, look.id)).output).not.toHaveProperty("deepDelivered"); await noWrites();
});
it("飞书关闭时分享沿用没有触发消息的错误，不发通知也不改交互", async () => {
  const look = await createRun(app, { userId: "owner", kind: "first-look", title: "核对导出", input });
  const payload: CardPayload = { lookRunId: look.id, stage: "first", body: { title: "帮你回复", color: "green", blocks: [{ markdown: "模板需要更新。" }] }, buttons: { share: true, dismiss: true }, share: "模板需要更新。", chatId: "oc_example", replyTo: "om_question", source: "rule" };
  await run(app.db, "insert into card_interactions(id,message_id,purpose,allowed,payload,created_at,status,bot) values (?,?,?,?,?,?,'open','main')", "old-interaction", "om_old", "first-look", '["ou_owner"]', JSON.stringify(payload), new Date().toISOString());
  const interactions = () => all<{ status: string; payload: string }>(app.db, "select status,payload from card_interactions");
  const before = await interactions();
  expect(before.map(r => ({ status: r.status, payload: JSON.parse(r.payload) }))).toEqual([{ status: "open", payload }]);
  disable();
  const result = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_old" }, action: { value: { action: "share" } } }, async () => "本人");
  expect(result.toast).toEqual({ type: "error", content: "没有办成：需要 chatId、userId 或 replyTo" });
  expect(await interactions()).toEqual(before);
  expect(calls).toEqual([]); expect(await all(app.db, "select id from notifications")).toEqual([]);
});
it("飞书关闭再打开时原处理者重新可用", () => {
  const channel = firstLookChannel(); expect(channel).toBeDefined(); disable(); syncModules({}); expect(firstLookChannel()).toBe(channel);
});
