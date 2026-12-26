import { afterEach, expect, it, vi } from "vitest";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { assistantChannel, assistantChannels } from "../../../src/loops/chat/channel-points.ts";
import { setLarkBotClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { readLarkSecrets, setRegisterAppForTests } from "../../../src/adapters/channels/lark/lark-setup.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import "../../../src/adapters/channels/lark/hooks/chat.ts";

const start = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../../src/adapters/channels/lark/bot/lark-bot.ts", () => ({ startLarkBot: start }));

afterEach(() => {
  setLarkBotClient("project", null);
  setRegisterAppForTests(null);
  start.mockClear();
  syncModules({ modules: { disabled: [] } });
});

it("飞书助手处理者随模块关闭消失，重新打开恢复同一处理者", () => {
  const channel = assistantChannel("lark")!;
  expect(assistantChannels()).toEqual([channel]);
  for (const key of ["enabled", "main", "bindings", "saveBindings", "botInfo", "checkApp", "saveSecret", "startBot", "registerBot"] as const) expect(channel[key]).toBeTypeOf("function");
  syncModules({ modules: { disabled: ["lark"] } });
  expect(assistantChannels()).toEqual([]);
  expect(assistantChannel("lark")).toBeNull();
  syncModules({ modules: { disabled: [] } });
  expect(assistantChannels()).toEqual([channel]);
});

it("飞书助手处理者提供主应用和额外助手配置，并经同一入口保存", async () => {
  const app = await testApp();
  try {
    testLarkConfig(app).enabled = true;
    testLarkConfig(app).appId = "cli_main";
    testLarkConfig(app).bots = [{ id: "project", appId: "cli_project", agent: "assistant", enabled: true }];
    const channel = assistantChannel("lark")!;
    expect(channel.enabled(app)).toBe(true);
    expect(channel.main(app)).toEqual({ appId: "cli_main", enabled: true });
    expect(channel.bindings(app)).toEqual(testLarkConfig(app).bots);
    await channel.saveBindings(app, [{ id: "writing", appId: "cli_writing", agent: "assistant", enabled: false }]);
    expect(testLarkConfig(app).bots).toEqual([{ id: "writing", appId: "cli_writing", agent: "assistant", enabled: false }]);
  } finally { app.db.close(); }
});

it("botInfo 和 saveSecret 使用现有机器人表和密钥存储", async () => {
  const app = await testApp();
  try {
    const channel = assistantChannel("lark")!;
    setLarkBotClient("project", {}, "ou_bot", "项目 A 助手");
    expect(channel.botInfo("project")).toMatchObject({ openId: "ou_bot", name: "项目 A 助手" });
    expect(channel.botInfo("missing")).toBeNull();
    channel.saveSecret(app.home, { appId: "cli_project", appSecret: "test-secret", name: "项目 A 助手", brand: "lark" });
    expect(readLarkSecrets(app.home).cli_project).toMatchObject({ appSecret: "test-secret", name: "项目 A 助手", brand: "lark" });
  } finally { app.db.close(); }
});

it("checkApp 把凭据和假请求原样交给现有检查入口", async () => {
  const request = vi.fn(async () => new Response(JSON.stringify({ code: 1, msg: "无效凭据" }))) as unknown as typeof fetch;
  const result = await assistantChannel("lark")!.checkApp("cli_project", "test-secret", request);
  expect(result).toMatchObject({ missingScopes: [], error: expect.stringContaining("无效凭据") });
  expect(request).toHaveBeenCalledWith(expect.stringContaining("/tenant_access_token/"), expect.objectContaining({ body: JSON.stringify({ app_id: "cli_project", app_secret: "test-secret" }) }));
});

it("registerBot 使用现有设备流，保留扫码、状态和取消参数", async () => {
  const signal = new AbortController().signal;
  const qr = vi.fn();
  const status = vi.fn();
  const register = vi.fn(async (options: any) => {
    options.onQRCodeReady({ url: "https://example.com/authorize", expireIn: 120 });
    options.onStatusChange({ status: "confirmed" });
    return { client_id: "cli_project", client_secret: "test-secret", user_info: { open_id: "ou_member", tenant_brand: "lark" } };
  });
  setRegisterAppForTests(register as never);
  expect(await assistantChannel("lark")!.registerBot({ appId: "cli_project", name: "项目 A 助手", onQr: qr, onStatus: status, signal })).toEqual({ appId: "cli_project", appSecret: "test-secret", ownerOpenId: "ou_member", brand: "lark" });
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ appId: "cli_project", createOnly: false, signal }));
  expect(qr).toHaveBeenCalledWith("https://example.com/authorize", 120);
  expect(status).toHaveBeenCalledWith("confirmed");
});

it("startBot 原样传入应用和机器人引用，启动步骤用桩避免真实连接", async () => {
  const app = await testApp();
  try {
    await assistantChannel("lark")!.startBot(app, "project");
    expect(start).toHaveBeenCalledExactlyOnceWith(app, "project");
  } finally { app.db.close(); }
});
