import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import * as setup from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { scanTarget, updateLarkBotByScan } from "../../../../src/adapters/channels/lark/bot/lark-bot-check.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser, updateUser } from "../../../../src/core/users.ts";
import { createAssistant } from "../../../../src/loops/chat/assistants.ts";
import { rested, testApp, testLarkConfig, until } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  await setImmediate();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function fixture() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: "author", name: "小林", role: "member" });
  await createUser(app, { id: "admin", name: "小王", role: "admin" });
  await createUser(app, { id: "reader", name: "观察者", role: "observer" });
  testLarkConfig(app).appId = "cli_main";
  testLarkConfig(app).bots = [
    { id: "extra", appId: "cli_extra", agent: "assistant", enabled: true },
    { id: "mine", appId: "cli_mine", agent: "assistant", enabled: true, userId: "author" },
    { id: "view", appId: "cli_view", agent: "assistant", enabled: true, userId: "reader" },
  ];
  const bot = testLarkConfig(app).bots[1];
  const qr = "https://tenant.larkoffice.com/scan";
  const register = vi.spyOn(setup, "registerLarkBot").mockImplementation(async opts => {
    opts.onQr(qr, 600);
    return { appId: opts.appId!, appSecret: "test-only" };
  });
  const check = vi.spyOn(setup, "checkLarkApp").mockResolvedValue({ missingScopes: [], botName: "项目助手" });
  const notices = () => all(app.db, "select user_id,title from notifications where title like '飞书机器人%'");
  const secrets = () => setup.readLarkSecrets(app.home);
  return { app, bot, qr, register, check, notices, secrets };
}

it("扫码只认当前助手的主人，成员不能代改主机器人，管理员不能代改成员的应用", async () => {
  const { app, register, qr, notices, secrets } = await fixture();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = async (user: string) => ({ authorization: "Bearer " + await createApiToken(app, user) });
    const url = "/api/lark/bot-check";
    const scan = async (user: string, ref: string) => server.inject({
      method: "POST", url: url + "/" + ref + "/scan", headers: await headers(user), payload: { userId: "author", appId: "cli_main" },
    });
    for (const [user, ref] of [["author", "main"], ["author", "extra"], ["owner", "mine"], ["admin", "mine"], ["reader", "view"], ["owner", "unknown"]])
      expect((await scan(user, ref)).statusCode).toBe(403);
    expect(register).not.toHaveBeenCalled();
    expect((await scan("author", "mine")).json()).toEqual({ url: qr, expiresInMinutes: 10 });
    await until(async () => (await notices()).length === 1);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ appId: "cli_mine" }));
    expect(Object.keys(secrets())).toEqual(["cli_mine"]);
    expect(await notices()).toEqual([{ user_id: "author", title: expect.stringContaining("已更新") }]);

    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('author','settings.channels.view','global','','allow','0','owner','0')");
    const member = (await server.inject({ url, headers: await headers("author") })).json();
    expect(member.bots).toMatchObject([{ canScan: false }, { canScan: false }, { canScan: true }, { canScan: false }]);
    expect(JSON.stringify(member)).not.toMatch(/cli_mine|test-only|appSecret/);
    const owner = (await server.inject({ url, headers: await headers("owner") })).json();
    expect(owner.bots).toMatchObject([{ canScan: true }, { canScan: true }, { canScan: false }, { canScan: false }]);
    expect((await scan("owner", "main")).json()).toHaveProperty("url", qr);
    await until(async () => (await notices()).length === 2);
    expect(secrets()).toHaveProperty("cli_main");
    expect(await notices()).toContainEqual({ user_id: "owner", title: expect.stringContaining("已更新") });
  } finally {
    await server.close();
  }
});

it("重复的引用、共用应用、停用的助手都不能更新", async () => {
  const { app, bot } = await fixture();
  const target = () => scanTarget(app, "mine", "author");
  expect(await target()).toBe("cli_mine");
  bot.enabled = false;
  expect(await target()).toBeNull();
  bot.enabled = true;
  bot.appId = "cli_main";
  expect(await target()).toBeNull();
  expect(await scanTarget(app, "main", "owner")).toBeNull();
  bot.appId = "cli_mine";
  testLarkConfig(app).bots.push({ ...bot, appId: "cli_another", enabled: false });
  expect(await target()).toBeNull();
});

it("出码前换了主人，原请求拿不到链接", async () => {
  const { app, bot, register, secrets, check } = await fixture();
  let aborted = false;
  register.mockImplementationOnce(async opts => {
    bot.userId = "admin";
    opts.onQr("https://tenant.larkoffice.com/scan", 600);
    aborted = !!await until(() => opts.signal?.aborted);
    return { appId: "cli_mine", appSecret: "discard" };
  });
  expect(await updateLarkBotByScan(app, "mine", "author")).toHaveProperty("error");
  await setImmediate();
  expect(aborted).toBe(true);
  expect(check).not.toHaveBeenCalled();
  expect(secrets()).toEqual({});
});

it.each(["换人", "换应用", "停用账号", "停用助手", "移除助手"])("扫码后核对应用期间%s，没有写入密钥或发出成功通知", async change => {
  const { app, bot, check, secrets, notices } = await fixture();
  let finish!: () => void;
  check.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ missingScopes: [] }); }));
  expect(await updateLarkBotByScan(app, "mine", "author")).toHaveProperty("url");
  await until(() => finish);
  if (change === "换人") bot.userId = "admin";
  if (change === "换应用") bot.appId = "cli_new";
  if (change === "停用账号") await updateUser(app, "author", { disabled: true });
  if (change === "停用助手") bot.enabled = false;
  if (change === "移除助手") testLarkConfig(app).bots = [];
  finish();
  await rested();
  expect(secrets()).toEqual({});
  expect(await notices()).toEqual(change === "停用账号" ? [] : [{ user_id: "author", title: "飞书机器人未能更新" }]);
});

it("未通过飞书校验的应用不能抢占绑定", async () => {
  const { app, check, secrets } = await fixture();
  check.mockResolvedValueOnce({ missingScopes: [], error: "应用不可用" });
  await expect(createAssistant(app, "author", { appId: "cli_new", appSecret: "discard" })).rejects.toThrow(/验证飞书应用/);
  expect(testLarkConfig(app).bots.some(b => b.appId === "cli_new")).toBe(false);
  expect(secrets()).toEqual({});
});

it("新建助手等待飞书时，另一人先绑定同一个应用，后完成的请求不能覆盖", async () => {
  const { app, bot, check, secrets } = await fixture();
  check.mockImplementationOnce(async () => {
    bot.appId = "cli_new";
    return { missingScopes: [] };
  });
  await expect(createAssistant(app, "admin", { appId: "cli_new", appSecret: "discard" })).rejects.toThrow(/已经绑定/);
  expect(secrets()).toEqual({});
});
