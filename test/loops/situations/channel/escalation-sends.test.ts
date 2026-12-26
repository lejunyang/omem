import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one } from "../../../../src/core/db.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as inbox from "../../../../src/kernel/agent/session/inbox.ts";
import { getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { listSituations, routeSituation } from "../../../../src/loops/situations/instances.ts";
import { escalateSituation } from "../../../../src/loops/situations/escalations.ts";
import type { Escalation } from "../../../../src/loops/situations/escalation-schema.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { onLarkSent, sendLark, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { rememberPerson } from "../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
const stops: (() => void)[] = [];
const create = vi.fn(async (_req: unknown) => ({ code: 0, data: { message_id: "om_sent", chat_id: "oc_demo" } }));
const receipts: unknown[] = [];
beforeEach(() => {
  vi.spyOn(inbox, "receive").mockImplementation(async (app, input) => ({
    thread: await getThread(app, input.conversationId!), messageId: null, merged: false, reply: null, started: "new",
    runId: (await createRun(app, { kind: "ask", userId: input.userId, title: "测试处理", lane: input.conversationId, input: { conversationId: input.conversationId } })).id,
  }));
  setLarkClient({ im: { message: { create }, chatMembers: { create: async () => ({ code: 0, data: {} }) } } } as never);
  onLarkSent(r => { receipts.push(r); });
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  create.mockClear();
  receipts.length = 0;
  onLarkSent(null);
  setLarkClient(null);
  app?.db.close();
});

async function setup(step: Escalation["steps"][number], instance = true) {
  app = await testApp();
  if (instance) stops.push(registerChannel(app, larkChannelInstance(app, "main")));
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "调查问题",
    knobs: { instanceKey: "chat", batchMinutes: 0, escalations: [{ id: "manual", scene: "要判断", reason: "manual", role: "产品", waitMinutes: 2, steps: [step] }] } });
  await routeSituation(app, context, { key: "start", kind: "message", at: new Date().toISOString(), via: "test",
    chat: { id: "oc_demo", name: "项目 A", kind: "group" },
    message: { id: "om_start", text: "问题", type: "text", mentionsBot: false, mentionsOwner: false } }, "rule");
  await rememberPerson(app, { name: "小王", botOpenId: "ou_demo" });
  const instanceRow = (await listSituations(app, "owner", { contextId: context.id }))[0];
  const runId = (await one<{ id: string }>(app.db, "select id from runs where lane=?", instanceRow.conversationId))!.id;
  return { i: instanceRow, runId };
}
const note = "请核对 [记录](src:s_demo#L1-L2)，@小王 看一下";

it.each([
  ["command", { kind: "command", text: "/demo-product [单](src:s_demo#L3-L3)" }],
  ["invite", { kind: "invite", people: ["小王"] }],
  ["mention", { kind: "mention", people: ["小王"] }],
] satisfies [string, Escalation["steps"][number]][])("%s 这一步经实例发出的飞书请求和原来的 sendLark 相同", async (_name, step) => {
  const { i, runId } = await setup(step);
  await escalateSituation(app, i, "manual", note, runId);
  const now = { requests: create.mock.calls.map(c => c[0]), receipts: receipts.splice(0) };
  create.mockClear();
  // What escalations.ts called before the change, with the same inputs.
  if (step.kind === "command") await sendLark({ chatId: "oc_demo", runId, conversationId: i.conversationId, bot: "main" }, { text: step.text });
  else if (step.kind === "invite") await sendLark({ chatId: "oc_demo", runId, bot: "main" }, { markdown: note });
  else await sendLark({ chatId: "oc_demo", runId, bot: "main" }, { markdown: `<at id=ou_demo></at> ${note}` });
  expect(now).toEqual({ requests: create.mock.calls.map(c => c[0]), receipts });
  expect(now.requests).toHaveLength(1);
  expect(JSON.stringify(now.requests)).toContain("src:s_demo");
  if (step.kind === "mention") expect(JSON.stringify(now.requests)).toContain("<at id=ou_demo></at>");
});

it("机器人没有实例时，这一步记下的错误和原来 sendLark 没连上时的那句相同", async () => {
  const { i, runId } = await setup({ kind: "command", text: "/demo-product" }, false);
  setLarkClient(null);
  const before = await sendLark({ chatId: "oc_demo", runId, bot: "main" }, { text: "/demo-product" }).then(() => "", (e: Error) => e.message);
  await escalateSituation(app, i, "manual", note, runId);
  expect(create).not.toHaveBeenCalled();
  expect(JSON.parse((await one<{ steps: string }>(app.db, "select steps from situation_escalations"))!.steps)).toEqual([expect.objectContaining({ error: before })]);
  expect(before).toBe("飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
});
