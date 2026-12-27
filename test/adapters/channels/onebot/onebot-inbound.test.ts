import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { deliverToThread } from "../../../../src/kernel/agent/session/inbox.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { channelOf, reach } from "../../../../src/kernel/channels/registry.ts";
import { sourceText } from "../../../../src/context/sources/store.ts";
import * as common from "../../../../src/kernel/channels/common.ts";
import { startOneBot } from "../../../../src/adapters/channels/onebot/onebot.ts";
import { testHome } from "../../../helpers.ts";

type Sent = { action: string; params: { message: string; user_id?: number; group_id?: number } };

describe("OneBot 入站空间和群前文", () => {
  let runtime: Awaited<ReturnType<typeof boot>>;
  let wss: WebSocketServer;
  let socket: WebSocket;
  let groupSpace: string;
  let privateSpace: string;
  const sent: Sent[] = [];

  afterEach(() => vi.restoreAllMocks());

  beforeAll(async () => {
    wss = new WebSocketServer({ port: 0 });
    const connected = new Promise<WebSocket>((resolve) => wss.once("connection", (s) => {
      s.on("message", (data) => sent.push(JSON.parse(String(data))));
      resolve(s);
    }));
    const port = (wss.address() as { port: number }).port;
    runtime = await boot(await testHome({
      agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
      sessions: { mergeMs: 0 },
      onebot: { url: `ws://127.0.0.1:${port}`, ownerUserId: "42" },
    }, "omem-onebot-inbound-"), { port: 0, quiet: true, background: false });
    groupSpace = (await createSpace(runtime.app, { name: "项目 A 群聊" })).id;
    privateSpace = (await createSpace(runtime.app, { name: "项目 A 私聊" })).id;
    runtime.app.config.onebot.groupSpaces = { "7": groupSpace, "8": groupSpace };
    runtime.app.config.onebot.defaultSpace = privateSpace;
    await startOneBot(runtime.app);
    socket = await connected;
  });

  afterAll(async () => {
    await channelOf(runtime.app, "onebot")?.stop?.();
    await releaseAll();
    await runtime.server.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  it("群里先发两句再由主人 @ 机器人，会话使用 groupSpaces，当前轮保留此前两句", async () => {
    for (const [userId, name, text] of [[99, "小王", "接口文档已更新"], [98, "小林", "周三开始联调"]] as const) {
      socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 7, user_id: userId, self_id: 1, sender: { nickname: name }, message: [{ type: "text", data: { text } }] }));
    }
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 7, user_id: 42, self_id: 1, sender: { nickname: "主人" }, message: [{ type: "at", data: { qq: "1" } }, { type: "text", data: { text: " 项目 A 现在怎么安排" } }] }));
    await expect.poll(() => sent.find((s) => s.params.group_id === 7), { timeout: 30000 }).toBeDefined();
    const thread = (await one<{ id: string; space_id: string }>(runtime.app.db, "select id,space_id from conversations where channel=? and external_id=? limit 1", "onebot", "group:7"))!;
    expect(thread.space_id).toBe(groupSpace);
    const message = (await one<{ text: string; meta: string }>(runtime.app.db, "select text,meta from messages where conversation_id=? and role='user' order by created_at desc limit 1", thread.id))!;
    expect(message.text).toBe("项目 A 现在怎么安排");
    const context = JSON.parse(message.meta).context;
    expect(context).toContain("小王: 接口文档已更新");
    expect(context).toContain("小林: 周三开始联调");
    expect(context).not.toContain("项目 A 现在怎么安排");
    const reply = sent.find((s) => s.params.group_id === 7)!;
    expect(reply.action).toBe("send_group_msg");
    expect(JSON.parse(reply.params.message).msgs).toEqual(["项目 A 现在怎么安排"]);
  }, 40000);

  it("主人私聊的首条消息在 defaultSpace 的项目空间建立会话并回到同一私聊", async () => {
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 42, self_id: 1, message: "项目 A 私聊进展" }));
    await expect.poll(() => sent.find((s) => s.params.user_id === 42), { timeout: 30000 }).toBeDefined();
    expect(await one(runtime.app.db, "select space_id,user_id from conversations where channel=? and external_id=? limit 1", "onebot", "private:42")).toEqual({ space_id: privateSpace, user_id: "owner" });
    const reply = sent.find((s) => s.params.user_id === 42)!;
    expect(reply.action).toBe("send_private_msg");
    expect(JSON.parse(reply.params.message).msgs).toEqual(["项目 A 私聊进展"]);
  }, 40000);

  it("主人通过 identities 登记的另一个私聊身份仍使用 defaultSpace", async () => {
    await linkIdentity(runtime.app, "owner", "onebot", "12");
    const before = sent.length;
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 12, message: "项目 A 的另一个私聊身份" }));
    await expect.poll(() => sent.length, { timeout: 30000 }).toBe(before + 1);
    expect(await one(runtime.app.db, "select space_id,user_id from conversations where channel=? and external_id=? limit 1", "onebot", "private:12")).toEqual({ space_id: privateSpace, user_id: "owner" });
    expect(sent.at(-1)).toMatchObject({ action: "send_private_msg", params: { user_id: 12 } });
  }, 40000);

  it("纯 @ 群消息保留空文本、群空间和去掉当条的前 15 行，进入真实会话入口", async () => {
    const answer = vi.spyOn(common, "answerFromChannel");
    const before = sent.length;
    for (let i = 1; i <= 17; i++) {
      socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 8, user_id: 99, self_id: 1, sender: { nickname: "小王" }, message: `群前文 ${i}` }));
    }
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 8, user_id: 42, self_id: 1, message: [{ type: "at", data: { qq: "1" } }] }));
    await expect.poll(() => answer.mock.calls.length, { timeout: 30000 }).toBe(1);
    const input = answer.mock.calls[0][1];
    expect(input).toMatchObject({ channel: "onebot", chatId: "group:8", isGroup: true, text: "", spaceId: groupSpace, userId: "owner" });
    expect(input.context?.split("\n").map((line) => line.split(": ")[1])).toEqual(Array.from({ length: 15 }, (_, i) => `群前文 ${i + 3}`));
    const result = await answer.mock.results[0].value;
    // The fake ACP answers even an empty message; keep the real entry point's result.
    expect(JSON.parse(result).msgs).toEqual([""]);
    await expect.poll(() => sent.length, { timeout: 30000 }).toBe(before + 1);
    expect(sent.at(-1)).toMatchObject({ action: "send_group_msg", params: { group_id: 8, message: result } });
    const thread = (await one<{ id: string; space_id: string }>(runtime.app.db, "select id,space_id from conversations where channel=? and external_id=? limit 1", "onebot", "group:8"))!;
    expect(thread.space_id).toBe(groupSpace);
    const message = (await one<{ text: string; meta: string }>(runtime.app.db, "select text,meta from messages where conversation_id=? and role='user' order by created_at desc limit 1", thread.id))!;
    expect(message.text).toBe("");
    expect(JSON.parse(message.meta).context).toBe(input.context);
  }, 40000);

  it("发给助手的问题只去掉机器人的 @ 段，保留其他人和原文中的数字，群材料保留原话", async () => {
    const answer = vi.spyOn(common, "answerFromChannel").mockResolvedValue(null);
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 7, user_id: 42, self_id: 1, message: [
      { type: "at", data: { qq: "1" } },
      { type: "text", data: { text: " 帮我问 " } },
      { type: "at", data: { qq: "12" } },
      { type: "text", data: { text: " 包名@123 对吗" } },
    ] }));
    await expect.poll(() => answer.mock.calls.length).toBe(1);
    expect(answer.mock.calls[0][1].text).toBe("帮我问 @12 包名@123 对吗");
    const source = (await one<{ id: string }>(runtime.app.db, "select id from sources where uri=? and space_id=? limit 1", "onebot:group:7", groupSpace))!;
    expect(await sourceText(runtime.app, source.id)).toContain("@1 帮我问 @12 包名@123 对吗");
  });

  it("空回答保持不发消息", async () => {
    const answer = vi.spyOn(common, "answerFromChannel").mockResolvedValue("");
    const before = sent.length;
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 42, message: "空回答测试" }));
    await expect.poll(() => answer.mock.calls.length).toBe(1);
    expect(sent).toHaveLength(before);
  });

  it("处理异常只记日志，聊天里不发错误提示", async () => {
    vi.spyOn(common, "answerFromChannel").mockRejectedValue(new Error("示例处理失败"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = sent.length;
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 42, message: "异常测试" }));
    await expect.poll(() => warn.mock.calls.some(([message]) => message === "[omem] OneBot 消息处理失败")).toBe(true);
    expect(sent).toHaveLength(before);
  });

  it("未点名的群消息和陌生人的 @ 都只记群材料，空私聊和陌生私聊不进入会话", async () => {
    const answer = vi.spyOn(common, "answerFromChannel");
    const before = sent.length;
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 7, user_id: 42, self_id: 1, message: "没有点名" }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 7, user_id: 99, self_id: 1, message: [{ type: "at", data: { qq: "1" } }] }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 42, message: "" }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 99, message: "陌生私聊" }));
    // A known private message after them marks that all prior WebSocket events were handled.
    answer.mockResolvedValue(null);
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 42, message: "接收回执" }));
    await expect.poll(() => answer.mock.calls.length).toBe(1);
    expect(answer.mock.calls[0][1].text).toBe("接收回执");
    const source = (await one<{ id: string }>(runtime.app.db, "select id from sources where uri=? and space_id=? limit 1", "onebot:group:7", groupSpace))!;
    const text = await sourceText(runtime.app, source.id);
    expect(text).toContain("没有点名");
    expect(text).toContain("99: @1");
    expect(sent).toHaveLength(before);
  });

  it("通知按主人和成员身份发到各自私聊，会话补发按原群地址分段", async () => {
    const member = await createUser(runtime.app, { name: "小王" });
    await linkIdentity(runtime.app, member.id, "onebot", "14");
    expect(await reach(runtime.app, member.id, "onebot")).toEqual({ channel: "onebot", chatId: "private:14", kind: "p2p" });
    const before = sent.length;
    await notify(runtime.app, { userId: "owner", title: "主人提醒", body: "项目 A", urgency: "urgent" });
    await notify(runtime.app, { title: "成员提醒", body: "项目 A", userId: member.id, urgency: "urgent" });
    await expect.poll(() => sent.length).toBe(before + 2);
    expect(sent.slice(before)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "send_private_msg", params: { user_id: 42, message: "主人提醒\n项目 A" } }),
      expect.objectContaining({ action: "send_private_msg", params: { user_id: 14, message: "成员提醒\n项目 A" } }),
    ]));
    const thread = (await one<{ id: string }>(runtime.app.db, "select id from conversations where channel=? and external_id=? limit 1", "onebot", "group:7"))!;
    expect(await deliverToThread(runtime.app, thread.id, "a".repeat(3000) + "后续进展")).toBe(true);
    await expect.poll(() => sent.length).toBe(before + 4);
    expect(sent.slice(-2).map((s) => s.params)).toEqual([{ group_id: 7, message: "a".repeat(3000) }, { group_id: 7, message: "后续进展" }]);
  });

  it("未绑主人时，已登记成员的私聊同样提示绑定", async () => {
    const member = await createUser(runtime.app, { name: "小林" });
    await linkIdentity(runtime.app, member.id, "onebot", "13");
    runtime.app.config.onebot.ownerUserId = "";
    const answer = vi.spyOn(common, "answerFromChannel");
    const before = sent.length;
    try {
      socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 13, message: "你好" }));
      await expect.poll(() => sent.length).toBe(before + 1);
      expect(sent.at(-1)).toEqual({ action: "send_private_msg", params: { user_id: 13, message: "这个机器人还没有绑定主人。请在 omem 配置中设置 onebot.ownerUserId 为 13，然后重启服务。" }, echo: expect.any(String) });
      expect(answer).not.toHaveBeenCalled();
    } finally { runtime.app.config.onebot.ownerUserId = "42"; }
  });

  it("关闭实例撤销收发和通知登记，并关闭 WebSocket", async () => {
    const inst = channelOf(runtime.app, "onebot")!;
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await inst.stop!(); await inst.stop!();
    await closed;
    expect(channelOf(runtime.app, "onebot")).toBeNull();
    expect(await reach(runtime.app, "owner", "onebot")).toBeNull();
    const thread = (await one<{ id: string }>(runtime.app.db, "select id from conversations where channel=? and external_id=? limit 1", "onebot", "group:7"))!;
    expect(await deliverToThread(runtime.app, thread.id, "关闭后补发")).toBe(false);
    const before = sent.length;
    await notify(runtime.app, { userId: "owner", title: "关闭后提醒", urgency: "urgent" });
    // notify delivery is asynchronous; this waits for the same event loop as the sink dispatch.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent).toHaveLength(before);
  });
});
