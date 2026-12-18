// front-separate.ts: the front desk moving another matter to a new Feishu topic. The root message (text,
// uuid, purpose, bot), the topic opened under it and the chat context the new conversation starts with are
// compared with what the code produced before it went through the instance (fixtures/front-separate.json).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as inbox from "../../../../src/kernel/agent/session/inbox.ts";
import { addMessage, createThread, type Thread } from "../../../../src/kernel/agent/session/threads.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { startSeparate } from "../../../../src/loops/chat/front-separate.ts";
import "../../../../src/adapters/channels/lark/hooks/sessions.ts";
import "../../../../src/adapters/channels/lark/hooks/chat.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { chatSpace } from "../../../../src/adapters/channels/lark/lark-personal.ts";
import { fakeLark, matchesFixture } from "./lark-fake.ts";

let app: App;
const undo: (() => void)[] = [];
beforeEach(() => {
  app = testApp();
  syncModules({});
  testLarkConfig(app).bots.push({ id: "helper", appId: "cli_helper", enabled: true } as never);
  vi.spyOn(inbox, "queueTurn").mockReturnValue({ runId: "queued-demo" } as never);
  vi.spyOn(inbox, "deliverToThread").mockResolvedValue(undefined as never);
});
afterEach(() => {
  for (const u of undo.splice(0).reverse()) u();
  vi.restoreAllMocks();
  syncModules({});
  app.db.close();
});

/** A front run in a Feishu conversation, for one message that belongs elsewhere. */
function front(channel: string, key: string, meta: Record<string, unknown>, group = true) {
  const t = createThread(app, { userId: "owner", spaceId: "personal", channel, key, settings: { group } });
  const initial = addMessage(app, t.id, "user", "原任务", null, {});
  const working = createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", lane: t.id, title: "原任务", input: { conversationId: t.id, messageIds: [initial] } });
  run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), working.id);
  const id = addMessage(app, t.id, "user", "退款改造的 <b>排期</b> 另外看一下\n第二行", null, meta);
  const r = createRun(app, { kind: "front", userId: "owner", spaceId: "personal", title: "前台", input: { conversationId: t.id, messageIds: [id], workingRunId: working.id } });
  run(app.db, "update runs set status='running' where id=?", r.id);
  return getRun(app, r.id);
}

/** What the new conversation got: where it is, and the messages copied into it (ids left out). */
function moved() {
  const [, next, copied] = vi.mocked(inbox.queueTurn).mock.calls.at(-1)! as unknown as [unknown, Thread, { text: string; meta: Record<string, unknown> }[]];
  const keep = ["context", "contextLabel", "externalId", "larkInThread", "topicId", "topicRootId"];
  const pointer = vi.mocked(inbox.deliverToThread).mock.calls.at(-1)!;
  return {
    thread: { channel: next.channel, key: next.key, lastMessageId: next.settings.lastMessageId, lastTopicId: next.settings.lastTopicId, group: next.settings.group },
    copied: copied.map(m => ({ text: m.text, ...Object.fromEntries(keep.filter(k => k in m.meta).map(k => [k, m.meta[k]])) })),
    pointer: pointer[2],
  };
}

it("另开话题：根消息、开话题的请求、新会话带的群上下文都和改动前相同", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `[小林 08:${String(i).padStart(2, "0")}] 群里第 ${i + 1} 条`);
  lines.splice(3, 0, "[小王 07:50 话题 omt_new_2] 话题的第一条", "[小王 07:51 话题 omt_new_1] 另一个话题的第一条");
  appendToSource(app, { spaceId: chatSpace(app, "lark", "oc_project"), kind: "chat", uri: "lark:oc_project", title: "项目 A 群", lines });
  const sender = { externalId: "om_original", larkSenderId: "ou_sender" };
  const cases: Record<string, [string, string, Record<string, unknown>, boolean?]> = {
    mainFromTopic: ["lark", "oc_project#omt_old", { ...sender, larkInThread: true }],
    mainFromChat: ["lark", "oc_project", { ...sender, larkInThread: false }],
    mainInThreadNoTopicKey: ["lark", "oc_project", { ...sender, larkInThread: true }],
    mainGuestNoMention: ["lark", "oc_project#omt_old", { externalId: "om_original", larkInThread: true, larkSenderId: "guest-1", asker: "小王" }],
    mainPrivate: ["lark", "oc_private#omt_old", { ...sender, larkInThread: true }, false],
    helperFromTopic: ["lark:helper", "oc_project#omt_old", { ...sender, larkInThread: true }],
    helperFromChat: ["lark:helper", "oc_project", { ...sender, larkInThread: false }],
  };
  const seen: Record<string, unknown> = {};
  for (const [name, [channel, key, meta, group]] of Object.entries(cases)) {
    const lark = fakeLark({ bots: ["main", "helper"] });
    const stops = [registerChannel(app, larkChannelInstance(app, "main")), registerChannel(app, larkChannelInstance(app, "helper"))];
    try {
      const r = front(channel, key, meta, group ?? true);
      const said = await startSeparate(app, r, " 退款改造 <排期> ");
      seen[name] = { said, ...lark.take([r.id]), ...moved() };
    } finally { for (const stop of stops) stop(); lark.stop(); }
  }
  matchesFixture(import.meta.dirname, "front-separate", seen);
});

it("机器人没连上：另开话题报的错和改动前相同，没有留下新会话", async () => {
  const failure = (channel: string, key: string, inThread: boolean) => startSeparate(app, front(channel, key, { externalId: "om_original", larkInThread: inThread, larkSenderId: "ou_sender" }), "新任务")
    .then(() => null, (e: Error & { status?: number }) => ({ message: e.message, status: e.status }));
  const main = { message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 };
  expect(await failure("lark", "oc_project#omt_old", true)).toEqual(main);
  expect(await failure("lark", "oc_project", false)).toEqual(main);
  expect(await failure("lark:helper", "oc_project", false)).toEqual({ message: "飞书机器人 helper 未连接", status: 503 });
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await failure("lark", "oc_project#omt_old", true)).toEqual(main);
  expect(inbox.queueTurn).not.toHaveBeenCalled();
});
