import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rested, testApp, testLarkConfig } from "../../../helpers.ts";
import { createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { assistantChannel } from "../../../../src/loops/chat/channel-points.ts";
import { createAssistant, listAssistants, scanNewAssistant, updateAssistant } from "../../../../src/loops/chat/assistants.ts";
import { readLarkSecrets } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import "../../../../src/adapters/channels/lark/hooks/chat.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const input = { appId: "cli_project", appSecret: " test-secret ", ownerOpenId: "ou_member", brand: "lark" as const };
beforeEach(async () => { app = await testApp(); syncModules({ modules: { disabled: [] } }); });
afterEach(() => { vi.restoreAllMocks(); setLarkBotClient("project", null); syncModules({ modules: { disabled: [] } }); app.db.close(); });

it("列表通过扩展点取机器人名，未连接时保留配置名和 connected=false", async () => {
  testLarkConfig(app).bots = [{ id: "project", appId: input.appId, agent: "assistant", enabled: true }];
  setLarkBotClient("project", {}, "ou_bot", "项目 A 助手");
  const info = vi.spyOn(assistantChannel("lark")!, "botInfo");
  expect(await listAssistants(app)).toMatchObject([{ name: "项目 A 助手", connected: true }]);
  expect(info).toHaveBeenCalledWith("project");
  setLarkBotClient("project", null);
  expect(await listAssistants(app)).toMatchObject([{ name: "project", connected: false }]);
});

it("创建助手通过扩展点验证凭据、保存密钥并启动成员自己的机器人", async () => {
  const userId = (await createUser(app, { name: "小王" })).id;
  testLarkConfig(app).enabled = true;
  const channel = assistantChannel("lark")!;
  const check = vi.spyOn(channel, "checkApp").mockResolvedValue({ missingScopes: [], error: "应用不可用" });
  await expect(createAssistant(app, userId, input)).rejects.toThrow("无法验证飞书应用，请检查 App ID、App Secret 和机器人权限");
  check.mockResolvedValue({ botName: "Project", missingScopes: [] });
  check.mockClear();
  const save = vi.spyOn(channel, "saveSecret");
  const start = vi.spyOn(channel, "startBot").mockResolvedValue(undefined);
  const created = await createAssistant(app, userId, input);
  expect(check).toHaveBeenCalledExactlyOnceWith(input.appId, "test-secret");
  expect(save).toHaveBeenCalledExactlyOnceWith(app.home, { ...input, appSecret: "test-secret", name: "Project" });
  expect(readLarkSecrets(app.home).cli_project).toMatchObject({ appSecret: "test-secret", brand: "lark", name: "Project" });
  expect(start).toHaveBeenCalledExactlyOnceWith(app, "project");
  expect(created).toMatchObject({ id: "project", userId, ownerOpenId: "ou_member", connected: false });
});

it("重新启用助手经同一扩展点启动，失败仍返回已保存且未连接的助手", async () => {
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).bots = [{ id: "project", appId: input.appId, agent: "assistant", enabled: false }];
  const start = vi.spyOn(assistantChannel("lark")!, "startBot").mockRejectedValue(new Error("连接失败"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await updateAssistant(app, "owner", "project", { enabled: true })).toMatchObject({ enabled: true, connected: false });
  expect(start).toHaveBeenCalledExactlyOnceWith(app, "project");
  expect(warn).toHaveBeenCalledWith("[omem] 助手 project 的机器人没有连上：", "连接失败");
});

it("扫码注册经扩展点保留链接、有效期和后续绑定", async () => {
  const channel = assistantChannel("lark")!;
  vi.spyOn(channel, "checkApp").mockResolvedValue({ missingScopes: [] });
  const register = vi.spyOn(channel, "registerBot").mockRejectedValue(new Error("飞书没有返回有效的应用凭据"));
  expect(await scanNewAssistant(app, "owner", {})).toEqual({ error: "飞书没有返回有效的应用凭据" });
  register.mockImplementation(async options => {
    options.onQr("https://example.com/authorize", 120);
    return { ...input, appSecret: "test-secret" };
  });
  register.mockClear();
  expect(await scanNewAssistant(app, "owner", { name: "项目 A" })).toEqual({ url: "https://example.com/authorize", expiresInMinutes: 2 });
  expect(register).toHaveBeenCalledWith({ name: "项目 A", onQr: expect.any(Function) });
  await vi.waitFor(async () => expect(await listAssistants(app)).toMatchObject([{ appId: input.appId }]));
  await rested();
});

it("模块关闭时目录为空，重新启用后恢复原目录", async () => {
  const channel = assistantChannel("lark")!;
  testLarkConfig(app).bots = [{ id: "project", appId: input.appId, agent: "assistant", enabled: false }];
  syncModules({ modules: { disabled: ["lark"] } });
  expect(await listAssistants(app)).toEqual([]);
  syncModules({ modules: { disabled: [] } });
  expect(await listAssistants(app)).toMatchObject([{ name: "project", connected: false }]);
});

it("模块关闭时助手 HTTP 目录为空，增删改和扫码创建返回 503", async () => {
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).bots = [{ id: "project", appId: input.appId, agent: "assistant", enabled: true }];
  app.config.modules.disabled = ["lark"];
  syncModules(app.config);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    expect((await server.inject("/api/assistants")).json()).toMatchObject({ assistants: [], larkEnabled: false });
    const requests = [
      server.inject({ method: "POST", url: "/api/assistants", payload: { appId: "cli_new", appSecret: "test-secret" } }),
      server.inject({ method: "POST", url: "/api/assistants/scan", payload: {} }),
      server.inject({ method: "PATCH", url: "/api/assistants/project", payload: { enabled: false } }),
      server.inject({ method: "DELETE", url: "/api/assistants/project" }),
    ];
    for (const response of await Promise.all(requests)) {
      expect(response.statusCode).toBe(503);
      expect(response.body).toContain("飞书模块已关闭");
    }
  } finally {
    await server.close();
  }
});
