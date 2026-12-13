import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { sendLark, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

afterEach(() => setLarkClient(null));

it("plain 发送和 sendLark 发 { text } 时飞书收到的请求相同，引用不改写", async () => {
  const app = testApp();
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
  const app = testApp();
  const isInChat = vi.fn(async (_req: unknown) => response);
  setLarkClient({ im: { chatMembers: { isInChat } } });
  try {
    expect(await larkChannelInstance(app, "main").inChat!("oc_demo")).toBe(expected);
    expect(isInChat).toHaveBeenCalledExactlyOnceWith({ path: { chat_id: "oc_demo" } });
  } finally { app.db.close(); }
});

it("查询抛异常或机器人没连上时是查不到", async () => {
  const app = testApp();
  try {
    expect(await larkChannelInstance(app, "main").inChat!("oc_demo")).toBeNull();
    setLarkClient({ im: { chatMembers: { isInChat: async () => { throw new Error("网络断了"); } } } });
    expect(await larkChannelInstance(app, "main").inChat!("oc_demo")).toBeNull();
  } finally { app.db.close(); }
});
