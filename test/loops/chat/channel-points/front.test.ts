import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace, findSpace } from "../../../../src/core/spaces.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { guestPolicyHandlers } from "../../../../src/kernel/channels/points.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as quick from "../../../../src/kernel/agent/backends/quick-role-ai.ts";
import * as inbox from "../../../../src/kernel/agent/session/inbox.ts";
import { runFrontDesk } from "../../../../src/loops/chat/front-desk.ts";
import { startSeparate } from "../../../../src/loops/chat/front-separate.ts";
import { guestSpaces, emptyGuestSpace } from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import "../../../../src/adapters/channels/lark/hooks/sessions.ts";

let app: ReturnType<typeof testApp>;
beforeEach(() => {
  app = testApp(); syncModules({});
  vi.spyOn(quick, "quickRoleAI").mockResolvedValue({ profileId: "fake", why: "测试" });
  vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已记录" } as never);
  vi.spyOn(inbox, "deliverToThread").mockResolvedValue(undefined as never);
});
const lark: (() => void)[] = [];
afterEach(() => { for (const stop of lark.splice(0)) stop(); vi.restoreAllMocks(); setLarkBotClient("project", null); syncModules({}); app.db.close(); });

function front(spaceId = "personal", channel = "lark", key = "oc_project", guest = true) {
  const t = createThread(app, { userId: "owner", spaceId, channel, key });
  const initial = addMessage(app, t.id, "user", "原任务", null, {});
  const working = createRun(app, { kind: "ask", userId: "owner", spaceId, lane: t.id, title: "原任务", input: { conversationId: t.id, messageIds: [initial] } });
  run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), working.id);
  const id = addMessage(app, t.id, "user", "另一件事", null, guest ? { asker: "小王", askerId: "ou_guest", larkSenderId: "ou_guest" } : { externalId: "om_original", larkInThread: true, larkSenderId: "ou_sender" });
  const r = createRun(app, { kind: "front", userId: "owner", spaceId, title: "前台", input: { conversationId: t.id, messageIds: [id], workingRunId: working.id } });
  run(app.db, "update runs set status='running' where id=?", r.id);
  return getRun(app, r.id);
}
const runFront = (r: ReturnType<typeof getRun>) => runFrontDesk({ app, run: r, signal: new AbortController().signal, event() {}, output() {} });

it("访客空间通过处理者保留业务空间及关联仓库，模型步骤使用桩", async () => {
  createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  createSpace(app, { id: "repo", name: "项目 A 代码", kind: "repo", rootPath: app.home, parentId: "project" });
  const expected = guestSpaces(app, "project");
  const spaces = vi.spyOn(guestPolicyHandlers().find(h => h.channel === "lark")!, "spaces");
  await runFront(front("project"));
  expect(spaces).toHaveBeenCalledExactlyOnceWith(app, "project");
  expect(runner.runRole).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: "project", spaces: expected, readScope: expected, guestTurn: true }));
});

it("没有访客可读空间时经 emptySpace 创建和原入口相同的占位空间", async () => {
  const expected = emptyGuestSpace(app);
  const empty = vi.spyOn(guestPolicyHandlers().find(h => h.channel === "lark")!, "emptySpace");
  await runFront(front());
  expect(empty).toHaveBeenCalledExactlyOnceWith(app);
  expect(runner.runRole).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: expected, spaces: [expected], readScope: [expected] }));
});

it("模块关闭时没有访客策略：访客什么都读不到，只落在空的占位空间里", async () => {
  createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  testLarkConfig(app).guests.spaces = ["project"];
  syncModules({ modules: { disabled: ["lark"] } });
  await runFront(front());
  expect(findSpace(app, "guest")).toMatchObject({ name: "访客（空）", kind: "topic" });
  expect(runner.runRole).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: "guest", spaces: ["guest"], readScope: ["guest"] }));
});

it("另开话题经渠道上下文仍由会话所属机器人发送相同 text 和 uuid", async () => {
  const create = vi.fn(async () => ({ code: 0, data: { message_id: "om_root" } }));
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_new", thread_id: "omt_new" } }));
  setLarkBotClient("project", { im: { message: { create, reply } } }, "ou_bot", "项目 A 助手");
  // The bot's channel instance, as startLarkBot registers it: the new topic is opened through it.
  lark.push(registerChannel(app, larkChannelInstance(app, "project")));
  vi.spyOn(inbox, "queueTurn").mockReturnValue({ runId: "queued-test" } as never);
  const r = front("personal", "lark:project", "oc_project#omt_old", false);
  expect(await startSeparate(app, r, "新任务")).toBe("已转到新话题，指路消息已留在原会话。");
  expect(create).toHaveBeenCalledExactlyOnceWith({ params: { receive_id_type: "chat_id" }, data: {
    receive_id: "oc_project", msg_type: "text", content: JSON.stringify({ text: '<at user_id="ou_sender"></at> 新任务\n\n> 另一件事' }), uuid: `front-root-${r.id}`,
  } });
  expect(reply).toHaveBeenCalledExactlyOnceWith({ path: { message_id: "om_root" }, data: {
    msg_type: "text", content: JSON.stringify({ text: "新任务" }), reply_in_thread: true, uuid: "topic-om_root",
  } });
  expect(inbox.queueTurn).toHaveBeenCalledWith(app, expect.objectContaining({ channel: "lark:project", key: "oc_project#omt_new" }), expect.any(Array), expect.objectContaining({ input: { separated: true, recoverReply: true } }));
});

it("飞书模块关闭后另开话题保留未连接时的原异常，非飞书仍能开新会话", async () => {
  vi.spyOn(inbox, "queueTurn").mockReturnValue({ runId: "queued-test" } as never);
  const before = await startSeparate(app, front("personal", "lark", "oc_project#omt_old", false), "新任务").catch((e: Error) => e.message);
  expect(before).toBe("飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
  syncModules({ modules: { disabled: ["lark"] } });
  await expect(startSeparate(app, front("personal", "lark", "oc_project#omt_old", false), "新任务")).rejects.toThrow(before);
  expect(await startSeparate(app, front("personal", "web", "web-project", false), "新任务")).toBe("已转到新会话，指路消息已留在原会话。");
});
