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
import { handToAssistant, runFrontDesk } from "../../../../src/loops/chat/front-desk.ts";
import { startSeparate } from "../../../../src/loops/chat/front-separate.ts";
import { guestSpaces, emptyGuestSpace } from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import "../../../../src/adapters/channels/lark/hooks/sessions.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp(); syncModules({});
  vi.spyOn(quick, "quickRoleAI").mockResolvedValue({ profileId: "fake", why: "测试" });
  vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已记录" } as never);
  vi.spyOn(inbox, "deliverToThread").mockResolvedValue(undefined as never);
});
const lark: (() => void)[] = [];
afterEach(() => { for (const stop of lark.splice(0)) stop(); vi.restoreAllMocks(); setLarkBotClient("project", null); syncModules({}); app.db.close(); });

async function front(spaceId = "personal", channel = "lark", key = "oc_project", guest = true, inThread = false) {
  const t = await createThread(app, { userId: "owner", spaceId, channel, key });
  const initial = await addMessage(app, t.id, "user", "原任务", null, {});
  const working = await createRun(app, { kind: "ask", userId: "owner", spaceId, lane: t.id, title: "原任务", input: { conversationId: t.id, messageIds: [initial] } });
  await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), working.id);
  const id = await addMessage(app, t.id, "user", "另一件事", null, guest ? { asker: "小王", askerId: "ou_guest", larkSenderId: "ou_guest" } : { externalId: "om_original", larkInThread: inThread, larkSenderId: "ou_sender" });
  const r = await createRun(app, { kind: "front", userId: "owner", spaceId, title: "前台", input: { conversationId: t.id, messageIds: [id], workingRunId: working.id } });
  await run(app.db, "update runs set status='running' where id=?", r.id);
  return getRun(app, r.id);
}
const runFront = (r: Awaited<ReturnType<typeof getRun>>) => runFrontDesk({ app, run: r, signal: new AbortController().signal, event() {}, output() {} });

it("访客空间通过处理者保留业务空间及关联仓库，模型步骤使用桩", async () => {
  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "repo", name: "项目 A 代码", kind: "repo", rootPath: app.home, parentId: "project" });
  const expected = await guestSpaces(app, "project");
  const spaces = vi.spyOn(guestPolicyHandlers().find(h => h.channel === "lark")!, "spaces");
  await runFront(await front("project"));
  expect(spaces).toHaveBeenCalledExactlyOnceWith(app, "project");
  expect(runner.runRole).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: "project", spaces: expected, readScope: expected, guestTurn: true }));
});

it("没有访客可读空间时经 emptySpace 创建和原入口相同的占位空间", async () => {
  const expected = await emptyGuestSpace(app);
  const empty = vi.spyOn(guestPolicyHandlers().find(h => h.channel === "lark")!, "emptySpace");
  await runFront(await front());
  expect(empty).toHaveBeenCalledExactlyOnceWith(app);
  expect(runner.runRole).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: expected, spaces: [expected], readScope: [expected] }));
});

it("模块关闭时没有访客策略：访客什么都读不到，只落在空的占位空间里", async () => {
  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  testLarkConfig(app).guests.spaces = ["project"];
  syncModules({ modules: { disabled: ["lark"] } });
  await runFront(await front());
  expect(await findSpace(app, "guest")).toMatchObject({ name: "访客（空）", kind: "topic" });
  expect(runner.runRole).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: "guest", spaces: ["guest"], readScope: ["guest"] }));
});

it("另开话题由会话所属机器人从对方那条消息下开，群里不另发消息", async () => {
  const create = vi.fn(async () => ({ code: 0, data: { message_id: "om_root" } }));
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_new", thread_id: "omt_new" } }));
  setLarkBotClient("project", { im: { message: { create, reply } } }, "ou_bot", "项目 A 助手");
  // The bot's channel instance, as startLarkBot registers it: the new topic is opened through it.
  lark.push(registerChannel(app, larkChannelInstance(app, "project")));
  vi.spyOn(inbox, "queueTurn").mockReturnValue({ runId: "queued-test" } as never);
  const r = await front("personal", "lark:project", "oc_project", false);
  expect(await startSeparate(app, r, "新任务")).toBe("已在对方那条消息下开了话题，主助手在里面接着做。");
  expect(create).not.toHaveBeenCalled();
  expect(inbox.deliverToThread).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledExactlyOnceWith({ path: { message_id: "om_original" }, data: {
    msg_type: "text", content: JSON.stringify({ text: "收到，在这个话题里处理。" }), reply_in_thread: true, uuid: "topic-om_original",
  } });
  expect(inbox.queueTurn).toHaveBeenCalledWith(app, expect.objectContaining({ channel: "lark:project", key: "oc_project#omt_new", title: "新任务" }), expect.any(Array), expect.objectContaining({ input: { separated: true, recoverReply: true } }));
});

it.each([["oc_project#omt_old", false], ["oc_project", true]])("已经在话题里的不再另开（会话 %s，消息在话题里=%s）", async (key, inThread) => {
  const queue = vi.spyOn(inbox, "queueTurn");
  const r = await front("personal", "lark", key, false, inThread);
  expect(await startSeparate(app, r, "新任务")).toContain("hand_to_assistant");
  expect((await getRun(app, r.id)).output.movedTo).toBeUndefined();
  expect(queue).not.toHaveBeenCalled();
  expect(await handToAssistant(app, r)).toContain("排在手上这一轮之后");
  expect(await getRun(app, String((await getRun(app, r.id)).output.handedTo))).toMatchObject({ kind: "ask", status: "queued", input: { afterTurn: true } });
});

it("飞书模块关闭后另开话题保留未连接时的原异常，非飞书仍能开新会话", async () => {
  vi.spyOn(inbox, "queueTurn").mockReturnValue({ runId: "queued-test" } as never);
  const before = await startSeparate(app, await front("personal", "lark", "oc_project", false), "新任务").catch((e: Error) => e.message);
  expect(before).toBe("飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务");
  syncModules({ modules: { disabled: ["lark"] } });
  await expect(startSeparate(app, await front("personal", "lark", "oc_project", false), "新任务")).rejects.toThrow(before);
  expect(await startSeparate(app, await front("personal", "web", "web-project", false), "新任务")).toBe("已转到新会话，指路消息已留在原会话。");
});
