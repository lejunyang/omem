import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { getRun, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import * as sessions from "../../../src/kernel/agent/session/sessions.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { groupName } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { watchChannel } from "../../../src/loops/intake/channel-points.ts";
import { registerListenRoutes } from "../../../src/loops/intake/listen-http.ts";
import { botInGroup, cannotObserve, observableChats, setBotInChatForTests, stillReads } from "../../../src/loops/intake/listen-member.ts";
import { prepareListen, queueListenLook } from "../../../src/loops/intake/listen-first-look.ts";
import { queueTriage, runListenTriage } from "../../../src/loops/intake/listen-triage.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

let app: App;
let server: ReturnType<typeof Fastify>;
const at = () => new Date().toISOString();
beforeEach(async () => {
  app = await testApp();
  server = Fastify();
  registerListenRoutes(server, app, () => "owner");
  setBotInChatForTests(null);
  vi.spyOn(sessions, "maybeSummarize").mockImplementation(async () => null);
});
afterEach(async () => {
  await server.close();
  setBotInChatForTests(null);
  setLarkClient(null);
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function cursor(id: string, name: string, kind = "group", muted = 0, lastTime = Date.now()) {
  await run(app.db, "insert into lark_cursors(chat_id,name,kind,chat_mode,muted,last_time,last_ids,updated_at) values(?,?,?,?,?,?,?,?)", id, name, kind, kind === "p2p" ? "p2p" : "group", muted, lastTime, "[]", at());
}
async function member() {
  await createUser(app, { id: "member", name: "小林" });
  await linkIdentity(app, "member", "lark", "ou_member");
}
async function listed(chatId: string, userId = "member") {
  await run(app.db, "insert into lark_chat_member_sync(chat_id,checked_at,ok) values(?,?,1)", chatId, at());
  await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", chatId, userId, at());
}

it("关注接口经处理者取群名和背景，保留游标、材料标题和群 id 的回退顺序", async () => {
  await cursor("oc_cursor", "项目 A");
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,?,?,?,?,?,?,?,?)", "s_title", "personal", "chat", "lark:oc_source", "项目 B", "h", "", at(), at());
  const ids = ["oc_cursor", "oc_source", "oc_unknown"];
  const channel = watchChannel("lark")!;
  const name = vi.spyOn(channel, "groupName");
  const seed = vi.spyOn(channel, "seedContext");
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values(?,?,?,?,?,?)", "om_seed", "oc_cursor", "小王", "user", "退款方案已确定", Date.now() - 1000);
  const response = await server.inject({ method: "POST", url: "/api/listen", payload: { chats: ids, knobs: { reply: "none", backlog: "off" } } });
  expect(response.statusCode).toBe(200);
  const context = response.json();
  expect(context.groups).toEqual(await seqMap(ids, async id => ({ id, name: await groupName(app, id) })));
  expect(name).toHaveBeenCalledWith(app, "oc_source");
  expect(seed).toHaveBeenCalledWith(app, expect.objectContaining({ id: context.id, userId: "owner", chats: ids }));
  expect((await threadMessages(app, context.conversationId)).some(m => m.text.includes("退款方案已确定"))).toBe(true);
  expect(sessions.maybeSummarize).toHaveBeenCalledWith(app, context.conversationId, 1);
  const detail = await server.inject({ method: "GET", url: "/api/lark/chats/oc_source/detail" });
  expect(detail.json().chat).toEqual({ id: "oc_source", name: "项目 B" });
});

it("可选的采集群处理者保留群类型、静音过滤和空群名的回退", async () => {
  const now = Date.now();
  await cursor("oc_group", "项目 A", "group", 0, now - 1000);
  await cursor("oc_topic", "", "topic", 0, now - 2000);
  await cursor("oc_muted", "项目 B", "group", 1, now);
  await cursor("oc_private", "私聊", "p2p", 0, now - 500);
  const capture = vi.spyOn(watchChannel("lark")!, "capturedGroups");
  const response = await server.inject({ method: "GET", url: "/api/listen/chats" });
  expect(response.statusCode).toBe(200);
  expect(response.json().chats).toEqual([
    { id: "oc_group", name: "项目 A", via: "capture" },
    { id: "oc_topic", name: "oc_topic", via: "capture" },
  ]);
  expect(capture).toHaveBeenCalledWith(app);
});

it("成员观察保留原成员名单和采集判定，入群查询经处理者并沿用十分钟缓存", async () => {
  await member();
  await cursor("oc_capture", "项目 A");
  await cursor("oc_bot", "项目 B");
  await listed("oc_capture");
  await listed("oc_bot");
  await listed("oc_out", "owner");
  await listed("oc_absent");
  await run(app.db, "insert into kv(key,value) values(?,?)", "lark_member_cursor:member:oc_capture", "{}");
  const request = vi.fn(async ({ url }: { url: string }) => ({ code: 0, data: { is_in_chat: url.includes("oc_bot") } }));
  setLarkClient({ request } as never);
  expect(await observableChats(app, "member")).toEqual([
    { id: "oc_capture", name: "项目 A", via: "capture" },
    { id: "oc_bot", name: "项目 B", via: "bot" },
  ]);
  expect(await cannotObserve(app, "member", "oc_capture")).toBeNull();
  expect(await cannotObserve(app, "member", "oc_bot")).toBeNull();
  expect(await cannotObserve(app, "member", "oc_out")).toBe("你不在这个群里（按飞书最近一次列出的群成员）");
  expect(await cannotObserve(app, "member", "oc_absent")).toBe("这个群你没有采集，机器人也不在里面：在 账号 里打开群聊采集，或把机器人拉进群");
  expect(await stillReads(app, "member", "oc_bot")).toBe(true);
  expect(await stillReads(app, "member", "oc_out")).toBe(false);
  expect(request.mock.calls.map(([args]) => args.url).sort()).toEqual([
    "/open-apis/im/v1/chats/oc_absent/members/is_in_chat",
    "/open-apis/im/v1/chats/oc_bot/members/is_in_chat",
  ]);
});

it("入群处理者仍把失败和缺失状态判为未入群，关闭模块后不使用旧的成功缓存", async () => {
  const request = vi.fn(async ({ url }: { url: string }) => {
    if (url.includes("throw")) throw new Error("读取失败");
    return url.includes("error") ? { code: 1, data: { is_in_chat: true } } : url.includes("missing") ? { code: 0, data: {} } : { code: 0, data: { is_in_chat: true } };
  });
  setLarkClient({ request } as never);
  for (const id of ["oc_throw", "oc_error", "oc_missing"]) expect(await botInGroup(app, id)).toBe(false);
  expect(await botInGroup(app, "oc_present")).toBe(true);
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await botInGroup(app, "oc_present")).toBe(false);
  expect(request).toHaveBeenCalledTimes(4);
});

it("飞书关闭时关注接口仍可创建，空采集列表和群 id 与没配飞书时相同", async () => {
  testLarkConfig(app).enabled = false;
  const before = await server.inject({ method: "GET", url: "/api/listen/chats" });
  const seed = vi.spyOn(watchChannel("lark")!, "seedContext");
  syncModules({ modules: { disabled: ["lark"] } });
  expect(watchChannel("lark")).toBeNull();
  const after = await server.inject({ method: "GET", url: "/api/listen/chats" });
  expect(after.statusCode).toBe(before.statusCode);
  expect(after.json()).toEqual(before.json());
  const made = await server.inject({ method: "POST", url: "/api/listen", payload: { chats: ["oc_unknown"], knobs: { reply: "none" } } });
  expect(made.statusCode).toBe(200);
  expect(made.json().groups).toEqual([{ id: "oc_unknown", name: "oc_unknown" }]);
  expect(seed).not.toHaveBeenCalled();
});

it("飞书关闭时成员的可观察群和拒绝原因与没配飞书时相同", async () => {
  await member();
  await listed("oc_member");
  setLarkClient(null);
  const before = { chats: await observableChats(app, "member"), why: await cannotObserve(app, "member", "oc_member") };
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await observableChats(app, "member")).toEqual(before.chats);
  expect(await cannotObserve(app, "member", "oc_member")).toBe(before.why);
});

it("飞书关闭时首次查看仍按原预筛准备消息，与没配飞书时相同且不启动 Agent", async () => {
  const context = await saveContext(app, { userId: "owner", kind: "place", chats: ["oc_look"], knobs: { reply: "none", firstLook: true } });
  const message = { id: "om_look", text: "退款接口报错", sender: "小王", at: at() };
  await addMessage(app, context.conversationId!, "user", message.text, null, { speaker: message.sender, externalId: message.id, chatId: "oc_look" });
  const id = (await queueListenLook(app, context, { id: "oc_look", name: "项目 A" }, message))!;
  const r = await getRun(app, id);
  const ctx = { app, run: r, signal: new AbortController().signal, event: vi.fn(), output: vi.fn() };
  const before = await prepareListen(ctx, r.input as Parameters<typeof prepareListen>[1]);
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await prepareListen(ctx, r.input as Parameters<typeof prepareListen>[1])).toEqual(before);
  expect(before).toMatchObject({ messages: [message], prefilter: "看过，要看" });
  expect((await getRun(app, id)).status).toBe("queued");
});

it("飞书关闭时群分诊仍按原批上限跳过，与没配飞书时相同且不启动 Agent", async () => {
  const context = await saveContext(app, { userId: "owner", kind: "place", chats: ["oc_triage"], knobs: { reply: "none", perDay: 1 } });
  const handled = await createRun(app, { userId: "owner", kind: "ask", lane: context.conversationId!, title: "已处理批次", input: {} });
  await run(app.db, "update runs set status='done' where id=?", handled.id);
  const message = await addMessage(app, context.conversationId!, "user", "退款接口报错", null, { speaker: "小王", externalId: "om_triage", chatId: "oc_triage" });
  const id = (await queueTriage(app, { id: "oc_triage", name: "项目 A" }, [{ contextId: context.id, messageId: message }], 0, [context]))!;
  const ctx = { app, run: await getRun(app, id), signal: new AbortController().signal, event: vi.fn(), output: vi.fn() };
  const before = await runListenTriage(ctx);
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await runListenTriage(ctx)).toEqual(before);
  expect(before).toMatchObject({ triage: [{ handle: false, by: "host", reason: "今天已经处理了 1 批，到了这个关注每天的上限（1）" }], handed: [] });
  expect((await getRun(app, id)).status).toBe("queued");
});
