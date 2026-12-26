import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialBrowser, CredentialDef } from "../../../../../packages/plugin-sdk/credential.ts";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../../src/core/users.ts";
import type { ToolContext } from "../../../../../src/kernel/tools/context.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../../src/kernel/agent/sandbox/sandbox.ts";
import { allCredentials, credentialHold, logoutCredential, myCredentials, registerCredential, startCredentialLogin, stopCredentialLogins } from "../../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialReady, credentialWaits, waitForCredential } from "../../../../../src/kernel/agent/credentials/credential-wait.ts";
import { browserProfilesFor, leaseBrowserLogin } from "../../../../../src/kernel/agent/credentials/browser/grants.ts";
import { decideBrowserLogin, requestBrowserLogin } from "../../../../../src/kernel/agent/credentials/browser/requests.ts";
import { testApp, rested, until } from "../../../../helpers.ts";

const kind = "example:sso", profile = "@" + kind, origin = "https://login.example.test";
const id = "member-a", spaceId = personalSpaceId(id), pending = "browser/" + kind;
const url = origin + "/login?code=private-link";
const args = ["omem-browser", "open", profile, "--url", "https://orders.example.test/report?secret=unpublished"];
const fixture = { subject: "private-subject", cookies: [{ name: "auth", value: "private-session" }] };
const login = vi.fn<CredentialDef["login"]>();
const session = vi.fn<CredentialBrowser["session"]>();
let app: App, unregister: () => void;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const fresh = () => new AbortController().signal;
const view = async () => (await myCredentials(app, id)).credentials.find(c => c.kind === kind)!.browser!;
const decision = (action = "allow", requestId?: string) => decideBrowserLogin(app, id, kind, { action, requestId, origin });
const lease = () => leaseBrowserLogin(app, id, profile, fresh());
async function task(conversation = true) {
  const conversationId = conversation ? (await createThread(app, { userId: id, spaceId, channel: "web" })).id : undefined;
  const runId = (await createRun(app, { userId: id, taken: true, kind: "ask", spaceId, title: "查看订单", input: { conversationId } })).id;
  const ctx: ToolContext = { app, userId: id, commandHomeUser: "member-b", actor: "agent", runId, spaceId, spaces: null, tools: null, commandSandbox: {} as NonNullable<ToolContext["commandSandbox"]> };
  return { ctx, conversationId, runId };
}
beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id, name: "成员甲" });
  await createUser(app, { id: "member-b", name: "成员乙" });
  setSandboxSupportForTests({ ok: true, bwrap: "/fixture" });
  login.mockReset().mockResolvedValue({ user: "账号甲" });
  session.mockReset().mockResolvedValue(fixture);
  unregister = await registerCredential("example", { id: "sso", name: "示例登录", provides: { browser: { origin, session } }, login }, undefined, app);
});
afterEach(async () => {
  stopCredentialLogins(); unregister();
  await rested();
  app.db.close(); rmSync(app.home, { recursive: true, force: true });
  setSandboxSupportForTests(undefined);
});

it("只发一次申请，首次官方登录和验证完成后原对话才继续，重复回调不会再发起授权", async () => {
  const go = deferred(), verified = deferred();
  login.mockImplementationOnce(async (_ctx, show) => { await show({ url }); await go.promise; return { user: "账号甲" }; });
  session.mockImplementationOnce(async ctx => { expect(ctx.userId).toBe(id); await verified.promise; return fixture; });
  const { ctx, conversationId, runId } = await task();
  expect(await waitForCredential(app, id, kind, runId, id)).toBe(true);
  const request = () => requestBrowserLogin(ctx, args, fresh());
  expect(await request()).toContain("自动继续");
  expect(await request()).toContain("自动继续");
  expect(login).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  const requestId = (await view()).request!.id;
  const notices = () => all<{ user_id: string; title: string; body: string; link: string }>(app.db, "select user_id,title,body,link from notifications");
  expect(await notices()).toMatchObject([{ user_id: id, body: expect.stringContaining("orders.example.test"), link: "#/account?browser=" + requestId }]);
  expect(await credentialWaits(app, id, pending)).toHaveLength(1);
  expect(await credentialWaits(app, id, kind)).toHaveLength(0);
  await expect(decideBrowserLogin(app, "member-b", kind, { action: "allow", requestId, origin })).rejects.toThrow(/结束/);
  await expect(decision()).rejects.toThrow(/结束/);
  await expect(decision("allow", requestId)).resolves.toMatchObject({ url, enabled: false });
  await expect(decision("allow", requestId)).rejects.toThrow(/结束/);
  expect(await credentialReady(app, id, kind, "示例登录")).toBe(0);
  expect((await view()).enabled).toBe(false);
  expect(await notices()).toHaveLength(1);
  go.resolve();
  await expect.poll(async () => (await credentialHold(app, id, kind)).state).toBe("logged-in");
  expect(await view()).toMatchObject({ enabled: false, request: { approving: true } });
  expect(await credentialWaits(app, id, pending)).toHaveLength(1);
  await run(app.db, "update runs set status='done' where id=?", runId);
  verified.resolve();
  const messages = () => all<{ text: string }>(app.db, "select text from messages where conversation_id=? and text like '[授权]%'", conversationId!);
  await expect.poll(messages, { timeout: 15_000 }).toMatchObject([{ text: expect.stringContaining("open " + profile) }]);
  expect(await credentialWaits(app, id, pending)).toHaveLength(0);
  expect((await view()).enabled).toBe(true);
  expect(login).toHaveBeenCalledTimes(1);
  expect(session).toHaveBeenCalledTimes(1);
  await expect(decision("allow", requestId)).rejects.toThrow(/结束/);
  const visible = JSON.stringify([await notices(), await messages(), await myCredentials(app, id), await allCredentials(app),
    await all(app.db, "select * from kv"), await all(app.db, "select * from audit_events")]);
  expect(visible).not.toMatch(/private-link|private-session|private-subject|unpublished/);
  expect(JSON.stringify(await allCredentials(app))).not.toContain(requestId);
});

it("已有登录也要成员同意，验证的是发起人的账号，撤销关掉全部专用会话并保留原登录", async () => {
  await startCredentialLogin(app, id, kind);
  expect(await view()).toMatchObject({ profile, enabled: false });
  await expect(lease()).rejects.toThrow(/失效/);
  expect(session).not.toHaveBeenCalled();
  const { ctx } = await task(false);
  const opening = requestBrowserLogin(ctx, args, fresh());
  await until(async () => (await view()).request);
  const requestId = (await view()).request!.id;
  expect(await decision("allow", requestId)).toEqual({ enabled: true });
  expect(await opening).toBeNull();
  const first = await lease(), second = await lease();
  expect(first.cookies[0]).toMatchObject(fixture.cookies[0]!);
  expect(await first.lease.valid()).toBe(true);
  expect(session.mock.calls.every(([c]) => c.userId === id)).toBe(true);
  expect(await requestBrowserLogin(ctx, args, fresh())).toBeNull();
  expect(login).toHaveBeenCalledTimes(1);
  expect(await browserProfilesFor(app, "owner")).toEqual([]);
  expect(await browserProfilesFor(app, "member-b")).toMatchObject([{ enabled: false }]);
  await decision("revoke");
  expect(first.lease.signal.aborted && second.lease.signal.aborted).toBe(true);
  expect((await credentialHold(app, id, kind)).state).toBe("logged-in");
  await expect(lease()).rejects.toThrow(/失效/);
});

it("换号、退出、重登、停用或插件卸载，原授权和正在使用的会话都不能再用", async () => {
  await startCredentialLogin(app, id, kind);
  await decision();
  const a = await lease();
  session.mockResolvedValueOnce({ ...fixture, subject: "another" });
  await expect(lease()).rejects.toThrow(/失效/);
  expect(a.lease.signal.aborted).toBe(true);
  await decision();
  const b = await lease();
  await startCredentialLogin(app, id, kind);
  expect(await b.lease.valid() || (await view()).enabled).toBe(false);
  await decision();
  const c = await lease();
  await logoutCredential(app, id, kind);
  expect(c.lease.signal.aborted).toBe(true);
  await startCredentialLogin(app, id, kind); await decision();
  const d = await lease();
  await run(app.db, "update users set disabled_at=? where id=?", new Date().toISOString(), id);
  await app.events.emit("member-access", id);
  expect(d.lease.signal.aborted).toBe(true);
  await run(app.db, "update users set disabled_at=null where id=?", id);
  expect((await view()).enabled).toBe(false);
  await decision();
  const e = await lease();
  unregister();
  expect(e.lease.signal.aborted).toBe(true);
  unregister = () => {};
});

it("拒绝后清掉等待，同轮不重复提，链接过期或被撤销后登录回调不会重新授权", async () => {
  const { ctx } = await task();
  await requestBrowserLogin(ctx, args, fresh());
  const first = (await view()).request!.id;
  await decision("deny", first);
  expect(await credentialWaits(app, id, pending)).toHaveLength(0);
  expect(await requestBrowserLogin(ctx, args, fresh())).toMatch(/停止/);
  const next = await task();
  await requestBrowserLogin(next.ctx, args, fresh());
  const second = (await view()).request!.id;
  await expect(decision("allow", first)).rejects.toThrow(/结束/);
  const go = deferred();
  login.mockImplementationOnce(async (_ctx, show) => { await show({ url }); await go.promise; return { user: "账号甲" }; });
  await decision("allow", second);
  await decision("revoke");
  go.resolve();
  await rested();
  expect((await credentialHold(app, id, kind)).state).not.toBe("logged-in");
  expect((await view()).enabled).toBe(false);
  expect(session).not.toHaveBeenCalled();
  expect(await one(app.db, "select id from messages where text like '[授权]%'")).toBeUndefined();
});

it("拒绝其他运行、访客、任意启动参数、非 HTTPS 链接和不安全的登录源", async () => {
  const { ctx } = await task();
  for (const input of [{ ...ctx, role: "guest" }, { ...ctx, commandSandbox: undefined }, { ...ctx, userId: "member-b" }, { ...ctx, runId: null }])
    expect(await requestBrowserLogin(input, args, fresh())).toMatch(/不能/);
  for (const argv of [[...args, "--header", "a=b"], [...args.slice(0, 4), "http://example.test"], [...args.slice(0, 4), "https://user@example.test"]])
    expect(await requestBrowserLogin(ctx, argv, fresh())).toMatch(/HTTPS/);
  expect((await view()).request).toBeUndefined();
  for (const bad of ["http://login.example.test", origin + "/other", origin + ":8443", "https://user@login.example.test"])
    await expect(registerCredential("sample", { id: "bad", name: "示例", login, provides: { browser: { origin: bad, session } } })).rejects.toThrow();
  await startCredentialLogin(app, id, kind);
  session.mockRejectedValueOnce(new Error("private-session"));
  await expect(decision()).rejects.toThrow("没能验证浏览器登录，请稍后重试");
  expect((await view()).enabled).toBe(false);
});

it("核验旧登录期间关闭申请会立即取消核验，迟到的结果不能恢复授权", async () => {
  await startCredentialLogin(app, id, kind);
  const go = deferred();
  session.mockImplementationOnce(async () => { await go.promise; return fixture; });
  const result = decision().catch((error: Error) => error.message);
  await until(() => session.mock.calls.length === 1);
  const signal = session.mock.calls[0][0].signal;
  expect(signal.aborted).toBe(false);
  await decision("revoke");
  expect(signal.aborted).toBe(true);
  expect(await result).toMatch(/验证|结束/);
  go.resolve();
  await rested();
  expect((await view()).enabled).toBe(false);
  expect((await credentialHold(app, id, kind)).state).toBe("logged-in");
  await expect(lease()).rejects.toThrow(/失效/);
});
