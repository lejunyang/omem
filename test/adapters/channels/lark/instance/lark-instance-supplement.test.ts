import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { sendLark, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

afterEach(() => setLarkClient(null));

it("plain 发送和 sendLark 发 { text } 时飞书收到的请求相同，引用不改写", async () => {
  const app = await testApp();
  const create = vi.fn(async (_req: unknown) => ({ code: 0, data: { message_id: "om_sent", chat_id: "oc_demo" } }));
  setLarkClient({ im: { message: { create } } });
  try {
    const text = "请核对 [记录](src:s_demo#L1-L2) @小王";
    await sendLark({ chatId: "oc_demo", runId: "run_demo", bot: "main" }, { text });
    const ref = await larkChannelInstance(app, "main").send({ channel: "lark", chatId: "oc_demo", kind: "group" }, text, { runId: "run_demo", plain: true });
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(create.mock.calls[1][0]).toEqual({ params: { receive_id_type: "chat_id" }, data: { receive_id: "oc_demo", msg_type: "text", content: JSON.stringify({ text }) } });
    expect(ref).toEqual({ channel: "lark", chatId: "oc_demo", messageId: "om_sent" });
  } finally { app.db.close(); }
});

it.each([
  ["在群", { code: 0, data: { is_in_chat: true } }, true],
  ["不在群", { code: 0, data: { is_in_chat: false } }, false],
  ["查不到", { code: 0, data: {} }, null],
  ["飞书拒绝", { code: 99991663, msg: "no permission" }, null],
] as const)("机器人在不在群：%s", async (_name, response, expected) => {
  const app = await testApp();
  const isInChat = vi.fn(async (_req: unknown) => response);
  setLarkClient({ im: { chatMembers: { isInChat } } });
  try {
    expect(await larkChannelInstance(app, "main").inChat!("oc_demo")).toBe(expected);
    expect(isInChat).toHaveBeenCalledExactlyOnceWith({ path: { chat_id: "oc_demo" } });
  } finally { app.db.close(); }
});

it("查询抛异常或机器人没连上时是查不到", async () => {
  const app = await testApp();
  try {
    expect(await larkChannelInstance(app, "main").inChat!("oc_demo")).toBeNull();
    setLarkClient({ im: { chatMembers: { isInChat: async () => { throw new Error("网络断了"); } } } });
    expect(await larkChannelInstance(app, "main").inChat!("oc_demo")).toBeNull();
  } finally { app.db.close(); }
});

it("机器人在哪些群：翻页取全；飞书拒绝就报错，不当成一个群都没有", async () => {
  const app = await testApp();
  const list = vi.fn(async ({ params }: { params: { page_token?: string } }) => ({ code: 0, data: params.page_token
    ? { items: [{ chat_id: "oc_b", name: "" }], has_more: false }
    : { items: [{ chat_id: "oc_a", name: "项目 A" }], has_more: true, page_token: "next" } }));
  setLarkClient({ im: { chat: { list } } });
  try {
    expect(await larkChannelInstance(app, "main").groups!()).toEqual([{ id: "oc_a", name: "项目 A" }, { id: "oc_b", name: "没有名字的群" }]);
    setLarkClient({ im: { chat: { list: async () => ({ code: 99991663, msg: "no permission" }) } } });
    await expect(larkChannelInstance(app, "main").groups!()).rejects.toThrow("no permission");
  } finally { app.db.close(); }
});

it("群提问按机器人应用里绑定的 open_id 翻页找人，只 @ 事项主人", async () => {
  const app = await testApp();
  const member = await createUser(app, { id: "member", name: "小林" });
  await linkIdentity(app, member.id, "lark", "ou_member");
  const get = vi.fn(async ({ params }: { params: { page_token?: string } }) => ({ code: 0, data: params.page_token
    ? { items: [{ member_id: "ou_member", name: "小林" }], has_more: false }
    : { items: [{ member_id: "ou_other", name: "小林" }], has_more: true, page_token: "next" } }));
  const create = vi.fn(async (_req: unknown) => ({ code: 0, data: { message_id: "om_ask", chat_id: "oc_demo", thread_id: "omt_demo" } }));
  setLarkClient({ im: { chat: { get: async () => ({ data: { chat_mode: "topic" } }) },
    chatMembers: { isInChat: async () => ({ code: 0, data: { is_in_chat: true } }), get }, message: { create } } });
  try {
    const inst = larkChannelInstance(app, "main");
    const mention = await inst.groupMention!("oc_demo", member.id);
    const text = mention!('「项目 A <at user_id="all"></at>」现在到哪了？');
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0].params).toMatchObject({ member_id_type: "open_id", page_token: "next" });
    const ref = await inst.send({ channel: "lark", chatId: "oc_demo", kind: "group" }, text, { plain: true });
    expect(create).toHaveBeenCalledExactlyOnceWith({ params: { receive_id_type: "chat_id" }, data: {
      receive_id: "oc_demo", msg_type: "text", content: JSON.stringify({ text: '<at user_id="ou_member"></at> 「项目 A ＜at user_id="all"></at>」现在到哪了？' }),
    } });
    expect(ref).toEqual({ channel: "lark", chatId: "oc_demo", messageId: "om_ask", topicId: "omt_demo" });
  } finally { app.db.close(); }
});

it("没有绑定、机器人或本人不在群、关联的是私聊都不能群发提问", async () => {
  const app = await testApp();
  const member = await createUser(app, { id: "member", name: "小林" });
  const isInChat = vi.fn().mockResolvedValueOnce({ code: 0, data: { is_in_chat: false } }).mockResolvedValue({ code: 0, data: { is_in_chat: true } });
  const chat = vi.fn().mockResolvedValueOnce({ data: { chat_mode: "p2p" } }).mockResolvedValue({ data: { chat_mode: "group" } });
  const get = vi.fn(async () => ({ code: 0, data: { items: [{ member_id: "ou_other", name: "小林" }], has_more: false } }));
  setLarkClient({ im: { chat: { get: chat }, chatMembers: { isInChat, get } } });
  try {
    const mention = () => larkChannelInstance(app, "main").groupMention!("oc_demo", member.id);
    expect(await mention()).toBeNull();
    expect(isInChat).not.toHaveBeenCalled();
    await linkIdentity(app, member.id, "lark", "ou_member");
    expect(await mention()).toBeNull();
    expect(chat).not.toHaveBeenCalled();
    expect(await mention()).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(await mention()).toBeNull();
    expect(get).toHaveBeenCalledOnce();
  } finally { app.db.close(); }
});
