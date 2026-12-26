import { afterEach, expect, it, vi } from "vitest";
import { createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { situationChats } from "../../../../src/loops/situations/channel-points.ts";
import "../../../../src/adapters/channels/lark/hooks/situations.ts";
import { readChat } from "../../../../src/adapters/channels/lark/identity/lark-invite.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { testApp, testHome } from "../../../helpers.ts";

afterEach(() => { setLarkCliForTests(null); syncModules({ modules: { disabled: [] } }); });

const cli = vi.fn(async (args: string[]) => {
  if (args[1] === "chats" && args[2] === "get") {
    const chat = args[args.indexOf("--chat-id") + 1];
    if (chat === "oc_gone") throw new Error("没有权限");
    return { code: 0, data: { name: chat === "oc_noname" ? "" : "项目 A 群", chat_mode: chat === "oc_single" ? "p2p" : chat === "oc_noname" ? undefined : "group", ...(chat === "oc_closed" ? { chat_status: "dissolved" } : {}) } };
  }
  if (args[0] === "api" && args[2].endsWith("/members/is_in_chat")) return { code: 0, data: { is_in_chat: !args[2].includes("oc_outside") } };
  throw new Error(`意外的调用：${args.join(" ")}`);
});

it.each(["oc_demo", "oc_single", "oc_closed", "oc_noname", "oc_outside", "oc_gone", "om_topic"])("绑群时读 %s：经扩展点和原来直接调 readChat 的结果、报错和 lark-cli 调用相同", async chat => {
  const app = await testApp();
  setLarkCliForTests(cli);
  try {
    const settle = (p: Promise<string>) => p.then(name => ({ name }), (e: Error) => ({ error: e.message }));
    cli.mockClear();
    const before = await settle(readChat(chat, true));
    const beforeCalls = cli.mock.calls.splice(0);
    const now = await settle(situationChats("lark")!.readChat(app, "owner", chat));
    expect(now).toEqual(before);
    expect(cli.mock.calls).toEqual(beforeCalls);
  } finally { app.db.close(); }
});

it("只有这台机器的主人能经扩展点读群", async () => {
  const app = await testApp();
  setLarkCliForTests(cli);
  try {
    cli.mockClear();
    const member = await createUser(app, { name: "小王" });
    await expect(situationChats("lark")!.readChat(app, member.id, "oc_demo")).rejects.toThrow("只有这台机器的主人能操作");
    expect(cli).not.toHaveBeenCalled();
  } finally { app.db.close(); }
});

it("飞书模块关着时没有读群的处理者", async () => {
  const app = await testApp(await testHome({ modules: { disabled: ["lark"] } }));
  try { expect(situationChats("lark")).toBeNull(); } finally { app.db.close(); }
});
