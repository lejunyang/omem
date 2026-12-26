import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig, rested } from "../../../../../helpers.ts";
import { all } from "../../../../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../../../../src/core/users.ts";
import { addNotificationSink } from "../../../../../../src/kernel/asks/notify.ts";
import { setSandboxSupportForTests } from "../../../../../../src/kernel/agent/sandbox/sandbox.ts";
import { createRun } from "../../../../../../src/kernel/agent/run/runs.ts";
import { myCredentials, registerCredential, startCredentialLogin, stopCredentialLogins } from "../../../../../../src/kernel/agent/credentials/credentials.ts";
import { requestBrowserLogin } from "../../../../../../src/kernel/agent/credentials/browser/requests.ts";
import { larkNotificationOutlet } from "../../../../../../src/adapters/channels/lark/bot/notifications.ts";
import { withBot } from "../../../../../../src/adapters/channels/lark/bot-context.ts";
import { handleCardAction } from "../../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setLarkBotClient } from "../../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import type { ToolContext } from "../../../../../../src/kernel/tools/context.ts";
import type { CredentialBrowser, CredentialDef } from "../../../../../../packages/plugin-sdk/credential.ts";

const id = "member-a", who = "ou_member", kind = "sample:sso", url = "https://login.example.test/authorize?token=private-link";
const spaceId = personalSpaceId(id);
let app: Awaited<ReturnType<typeof testApp>>, removeSink: () => void, unregister: () => void;
const sent = vi.fn(async (_r: { data: { content: string; receive_id: string } }) => ({ code: 0, data: { message_id: "om_apply" } }));
const patch = vi.fn(async (_r: { path: { message_id: string }; data: { content: string } }) => ({ code: 0, data: {} }));
const login = vi.fn<CredentialDef["login"]>(async () => ({ user: "示例账号" }));
const complete = vi.fn(async () => ({ user: "示例账号" }));
const prepareLogin = vi.fn(async () => ({ url, expiresInSec: 300, complete }));
const session = vi.fn<CredentialBrowser["session"]>(async () => ({ subject: "example-id", cookies: [{ name: "test", value: "private-cookie" }] }));
const view = async () => (await myCredentials(app, id)).credentials.find(c => c.kind === kind)!.browser!;
const click = (action: string, open_id = who) => handleCardAction(app, {
  operator: { open_id }, context: { open_message_id: "om_apply" }, action: { tag: "button", value: { action } },
});
const open = async () => {
  const runId = (await createRun(app, { userId: id, taken: true, kind: "ask", spaceId, title: "查看订单", input: {} })).id;
  const ctx: ToolContext = { app, userId: id, actor: "agent", runId, spaceId, spaces: null, tools: null,
    commandSandbox: {} as NonNullable<ToolContext["commandSandbox"]> };
  return requestBrowserLogin(ctx, ["omem-browser", "open", "@" + kind, "--url", "https://shop.example.test/order?private-query"], new AbortController().signal);
};
async function card() {
  await expect.poll(() => sent.mock.calls.length, { timeout: 8_000 }).toBe(1);
  const { data } = sent.mock.calls[0][0];
  expect(data.receive_id).toBe(who);
  expect(data.content).not.toContain("private-query");
  return data.content;
}
beforeEach(async () => {
  vi.clearAllMocks();
  app = await testApp();
  app.config.webUrl = "https://home.example.test";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await linkIdentity(app, (await createUser(app, { id, name: "小林" })).id, "lark", who);
  setSandboxSupportForTests({ ok: true, bwrap: "/fixture" });
  unregister = await registerCredential("sample", { id: "sso", name: "示例登录", login,
    provides: { browser: { origin: "https://login.example.test", prepareLogin, session } } }, undefined, app);
  setLarkBotClient("main", { im: { message: { create: sent, patch } } });
  const outlet = larkNotificationOutlet(app);
  removeSink = addNotificationSink((n, source) => { if (app === source && n.userId === id) return outlet.push(n); });
});
afterEach(async () => {
  removeSink(); stopCredentialLogins(); unregister();
  await rested();
  setLarkBotClient("main", null);
  setSandboxSupportForTests(undefined);
  app.db.close(); rmSync(app.home, { recursive: true, force: true });
});

it("私聊一张卡片，同意按钮同时回传并打开官方链接，只在成员同意且官方登录成功后继续", async () => {
  let approve!: () => void;
  const gate = new Promise<void>(done => { approve = done; });
  complete.mockImplementationOnce(async () => { await gate; return { user: "示例账号" }; });
  const opened = open();
  const first = await card();
  expect(JSON.parse(first).config.enable_forward).toBe(false);
  expect(first).toContain("同意并登录");
  expect(first).toContain(JSON.stringify([{ type: "callback", value: { action: "browser-allow" } }, { type: "open_url", default_url: url }]));
  expect(first).toContain("browser-deny");
  expect(first).not.toContain("home.example.test");
  expect(prepareLogin).toHaveBeenCalledOnce();
  expect(complete).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect((await click("browser-allow", "ou_owner")).toast.type).toBe("error");
  expect((await withBot("other", () => click("browser-allow"))).toast.type).toBe("error");
  expect((await click("credential-login")).toast.type).toBe("warning");
  expect(complete).not.toHaveBeenCalled();
  expect((await click("browser-allow")).toast.content).toContain("自动继续");
  await expect.poll(() => complete.mock.calls.length).toBe(1);
  expect((await view()).enabled).toBe(false);
  expect((await click("browser-allow")).toast.content).toContain("已经处理");
  approve();
  await expect(opened).resolves.toBeNull();
  expect((await view()).enabled).toBe(true);
  expect(complete).toHaveBeenCalledOnce();
  expect(session).toHaveBeenCalledOnce();
  expect(login).not.toHaveBeenCalled();
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  expect(patch.mock.calls[0][0].path.message_id).toBe("om_apply");
  expect(patch.mock.calls[0][0].data.content).toContain("已允许");
  expect(sent).toHaveBeenCalledOnce();
  expect(JSON.stringify([await all(app.db, "select * from notifications"), await all(app.db, "select * from card_interactions"),
    await all(app.db, "select * from audit_events"), await all(app.db, "select * from kv")])).not.toMatch(/private-link|private-cookie|private-query/);
});

it("已有登录时直接在卡片授权，不生成新链接，也不打开账号页", async () => {
  await startCredentialLogin(app, id, kind);
  const opened = open();
  const first = await card();
  expect(first).toContain("同意并继续");
  expect(first).not.toContain("open_url");
  expect(prepareLogin).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  await click("browser-allow");
  await expect(opened).resolves.toBeNull();
  expect(session).toHaveBeenCalledOnce();
  expect(login).toHaveBeenCalledOnce();
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  expect(sent).toHaveBeenCalledOnce();
});

it("拒绝后即使点过链接也不会完成登录，重放按钮无效", async () => {
  const opened = open();
  await card();
  await click("browser-deny");
  await expect(opened).resolves.toMatch(/未打开/);
  await click("browser-allow");
  expect(complete).not.toHaveBeenCalled();
  expect((await view()).enabled).toBe(false);
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  expect(patch.mock.calls[0][0].data.content).toContain("已拒绝");
});

it("官方短链接到期也结束申请，过期按钮不能启动登录", async () => {
  prepareLogin.mockResolvedValueOnce({ url, expiresInSec: 1, complete });
  const opened = open();
  await card();
  await expect(opened).resolves.toMatch(/未打开/);
  await click("browser-allow");
  expect(complete).not.toHaveBeenCalled();
  expect((await view()).request).toBeUndefined();
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  expect(patch.mock.calls[0][0].data.content).toContain("已过期");
});

it("本地登录仍在但官方已结束会话时，在原卡给出新链接，不重复征求同意", async () => {
  await startCredentialLogin(app, id, kind);
  session.mockResolvedValueOnce(null);
  let done!: () => void;
  const waiting = new Promise<void>(resolve => { done = resolve; });
  login.mockImplementationOnce(async (_ctx, show) => {
    await show({ url, expiresInSec: 300 });
    await waiting;
    return { user: "示例账号" };
  });
  const opened = open();
  expect(await card()).toContain("同意并继续");
  await click("browser-allow");
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  const second = patch.mock.calls[0][0];
  expect(second.path.message_id).toBe("om_apply");
  expect(second.data.content).toContain(url);
  expect(second.data.content).not.toContain("browser-allow");
  done();
  await expect(opened).resolves.toBeNull();
  await expect.poll(() => patch.mock.calls.length).toBe(2);
  expect(patch.mock.calls[1][0].data.content).toContain("已允许");
  expect(sent).toHaveBeenCalledOnce();
});

it("成员已在登录时复用尚有效的官方链接，用户只需完成同一次登录", async () => {
  let done!: () => void;
  const waiting = new Promise<void>(resolve => { done = resolve; });
  login.mockImplementationOnce(async (_ctx, show) => {
    await show({ url, expiresInSec: 300 });
    await waiting;
    return { user: "示例账号" };
  });
  await startCredentialLogin(app, id, kind, undefined, false);
  const opened = open();
  const first = await card();
  expect(first).toContain("同意并登录");
  expect(first).toContain(url);
  expect(prepareLogin).not.toHaveBeenCalled();
  await click("browser-allow");
  expect((await view()).enabled).toBe(false);
  done();
  await expect(opened).resolves.toBeNull();
  expect(login).toHaveBeenCalledOnce();
  expect(complete).not.toHaveBeenCalled();
  expect(session).toHaveBeenCalledOnce();
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  expect(sent).toHaveBeenCalledOnce();
});
