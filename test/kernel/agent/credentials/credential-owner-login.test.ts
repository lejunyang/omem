import { seqMap } from "../../../../src/core/seq.ts";
import { getEventListeners } from "node:events";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { credentialOutcome } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { alreadyResumed, cancelCredentialWaits, credentialReady, credentialWaits, waitForCredential, waitUntilCredentialReady } from "../../../../src/kernel/agent/credentials/credential-wait.ts";
import { checkCredential, credentialHold, credentialLoginPending, myCredentials, registerCredential, startCredentialLogin, stopCredentialLogins } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { rested, testApp } from "../../../helpers.ts";


const kind = "sample:sso";
let app: App;
let undo: (() => void)[];
let finish: (() => void) | null;
let fail: ((e: Error) => void) | null;
let check: ReturnType<typeof vi.fn<NonNullable<CredentialDef["check"]>>>;
beforeEach(async () => {
  app = await testApp(); undo = []; finish = null; fail = null;
  check = vi.fn<NonNullable<CredentialDef["check"]>>(async () => ({ state: "ok", user: "owner@example.test", expiresAt: Date.now() + 30 * 86400_000 }));
  const def: CredentialDef = { id: "sso", name: "示例授权",
    provides: { commands: [{ name: "acme", outcomes: { unauthenticated: [{ json: "$.error.code", equals: "AUTH_REQUIRED" }] } }] },
    async login() { throw new Error("成员登录不在这里测"); },
    // The tool's own device login: the link first, done when the test says so.
    ownerLogin: (_ctx, show) => new Promise((resolve, reject) => {
      show({ url: "https://auth.example.test/device?state=fixture" });
      finish = () => resolve({ user: "owner@example.test", expiresAt: Date.now() + 30 * 86400_000 + 1000 });
      fail = reject;
    }),
    check,
  };
  undo.push(await registerCredential("sample", def, () => ({}), app));
});
afterEach(async () => {
  vi.useRealTimers();
  stopCredentialLogins(); for (const fn of undo) fn();
  await rested();
  closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true });
});
// Saving the login precedes updating its card, removing the link and resuming waiting conversations.
const loginSettled = () => expect.poll(() => credentialLoginPending(app, "owner", kind), { timeout: 5_000 }).toBe(false);
async function finishLogin() {
  finish!();
  await loginSettled();
  expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in");
}
const cards = () => all<{ title: string; link: string | null; tone: string | null }>(app.db, "select title, link, json_extract(context, '$.tone') tone from notifications order by at, rowid");

it("借用在首次检查登录期间撤销会立即结束，迟到的结果不影响下一次等待", async () => {
  const settled = (p: Promise<boolean>) => Promise.race([p, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
  for (const late of [false, true]) {
    const stop = new AbortController();
    let release!: (ready: boolean) => void;
    const first = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
    const cancelled = waitUntilCredentialReady(app, "owner", kind, first, stop.signal);
    expect(first).toHaveBeenCalledOnce();
    stop.abort();
    expect(await settled(cancelled)).toBe(false);
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);

    const next = new AbortController();
    const check = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const waiting = waitUntilCredentialReady(app, "owner", kind, check, next.signal);
    release(late);
    await Promise.resolve();
    await credentialReady(app, "owner", kind, "示例授权");
    expect(await settled(waiting)).toBe(true);
    expect(getEventListeners(next.signal, "abort")).toHaveLength(0);
    await credentialReady(app, "owner", kind, "示例授权");
    expect(check).toHaveBeenCalledTimes(2);
    expect(first).toHaveBeenCalledOnce();
  }
});

it("登录尚未就绪时取消会移除订阅，已取消的请求不发起检查", async () => {
  const stop = new AbortController(), ready = vi.fn(() => false);
  const waiting = waitUntilCredentialReady(app, "owner", kind, ready, stop.signal);
  await Promise.resolve();
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(1);
  stop.abort();
  expect(await waiting).toBe(false);
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
  expect(await waitUntilCredentialReady(app, "owner", kind, ready, stop.signal)).toBe(false);
  await credentialReady(app, "owner", kind, "示例授权");
  expect(ready).toHaveBeenCalledOnce();
});

it("同一次登录唤醒多个借用请求，一个检查报错不妨碍其他请求", async () => {
  const { signal } = new AbortController();
  const failed = vi.fn().mockResolvedValueOnce(false).mockRejectedValue(new Error("检查失败"));
  const check = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const first = expect(waitUntilCredentialReady(app, "owner", kind, failed, signal)).rejects.toThrow("检查失败");
  const second = waitUntilCredentialReady(app, "owner", kind, check, signal);
  await credentialReady(app, "owner", kind, "示例授权");
  await first;
  expect(await second).toBe(true);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

it("首次登录检查已就绪或失败时清理订阅，检查中撤销则不采用成功结果", async () => {
  const stop = new AbortController(), { signal } = stop;
  const ready = vi.fn(() => true), failed = vi.fn(async () => { throw new Error("检查失败"); });
  expect(await waitUntilCredentialReady(app, "owner", kind, ready, signal)).toBe(true);
  await expect(waitUntilCredentialReady(app, "owner", kind, failed, signal)).rejects.toThrow("检查失败");
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  expect(await waitUntilCredentialReady(app, "owner", kind, () => { stop.abort(); return true; }, signal)).toBe(false);
  await credentialReady(app, "owner", kind, "示例授权");
  expect(ready).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
});

it("本人的凭据可以在 omem 里登录：卡片直接打开官方页面，完成后变成有效", async () => {
  expect((await myCredentials(app, "owner")).credentials[0]).toMatchObject({ machine: true, login: true });
  expect(await startCredentialLogin(app, "owner", kind)).toEqual({ url: "https://auth.example.test/device?state=fixture" });
  expect((await cards()).at(-1)).toMatchObject({ title: "omem 正在为你登录 示例授权", link: "https://auth.example.test/device?state=fixture" });
  expect((await cards()).at(-1)!.tone).toBe("warning");
  await finishLogin();
  expect((await credentialHold(app, "owner", kind)).user).toBe("owner@example.test");
  // The same card turns green, and the used link is no longer offered anywhere.
  expect(await cards()).toEqual([
    { title: "omem 正在为你登录 示例授权", link: null, tone: "warning" },
    { title: "示例授权 已登录", link: null, tone: "done" },
  ]);
});

it("登录进行中有命令报过期：登录完成后不再把新登录标成过期、也不发“登录过期了”", async () => {
  await startCredentialLogin(app, "owner", kind);
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "定时查询", input: {} });
  const rejected = await credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: JSON.stringify({ error: { code: "AUTH_REQUIRED" } }) });
  expect(rejected.reason).toBe("failed");
  expect((await cards()).map((c) => c.title)).toEqual(["omem 正在为你登录 示例授权"]);
  expect(await credentialWaits(app, "owner", kind)).toHaveLength(0);
  expect(check).not.toHaveBeenCalled();
  await finishLogin();
  expect((await cards()).map((c) => c.title)).toEqual(["omem 正在为你登录 示例授权", "示例授权 已登录"]);
});

it("插件结果钩子报过期，但登录探测超时：命令仍失败，不动旧登录、不催授权", async () => {
  await checkCredential(app, "owner", kind, { remind: false });
  undo.pop()!();
  check.mockClear().mockImplementation(() => new Promise(() => {}));
  const hook = vi.fn(() => ({ reason: "expired" as const }));
  undo.push(await registerCredential("sample", { id: "sso", name: "示例授权", check,
    login: async () => ({ user: "sample" }), provides: { commands: [{ name: "acme", outcome: hook }] } }, () => ({}), app));
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "定时查询", input: {} });
  const before = await credentialHold(app, "owner", kind);
  vi.useFakeTimers();
  try {
    const rejected = credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: "endpoint refused" });
    // The probe timeout starts only after the login has been read from the database.
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce(), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await rejected).toMatchObject({ reason: "failed", notice: expect.stringContaining("没有确认账号失效") });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(await credentialHold(app, "owner", kind)).toEqual(before);
    expect(await cards()).toEqual([]);
    expect(await credentialWaits(app, "owner", kind)).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

it("复查说有效但未更新已过的旧截止期：既不认定登录健康，也不催授权", async () => {
  await checkCredential(app, "owner", kind, { remind: false });
  await run(app.db, "update credential_holds set expires_at = ? where user_id='owner' and kind=?", Date.now() - 1_000, kind);
  const before = await credentialHold(app, "owner", kind);
  check.mockResolvedValueOnce({ state: "ok" });
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "定时查询", input: {} });
  const rejected = await credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: '{"error":{"code":"AUTH_REQUIRED"}}' });
  expect(rejected).toMatchObject({ reason: "failed", notice: expect.stringContaining("没有确认账号失效") });
  expect(await credentialHold(app, "owner", kind)).toEqual(before);
  expect(await cards()).toEqual([]);
});

it("登录没完成：同一张卡片改成失败，旧链接去掉、打开它会重新登录；登录进行中不另发“过期”提醒", async () => {
  await startCredentialLogin(app, "owner", kind);
  // A command reports the login expired while this login is still waiting.
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "定时查询", input: {} });
  const reported = credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: JSON.stringify({ error: { code: "AUTH_REQUIRED" } }) });
  fail!(new Error("设备码过期"));
  await reported;
  await loginSettled();
  expect(await cards()).toEqual([
    { title: "omem 正在为你登录 示例授权", link: null, tone: "warning" },
    { title: "示例授权 没有登录成功", link: "#/account?login=sample%3Asso", tone: "warning" },
  ]);
});

it("对话里的命令经检查确认没登录：宿主发起登录、告诉助手别自己轮询，授权完成后这段对话接着做", async () => {
  check.mockResolvedValueOnce({ state: "missing" });
  const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查审核记录", input: { conversationId: thread.id } });
  const out = await credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: JSON.stringify({ status: "error", error: { code: "AUTH_REQUIRED" } }) });
  expect(out).toMatchObject({ reason: "unauthenticated" });
  expect((out as { notice?: string }).notice).toContain("授权完成后这段对话会自动接着做");
  expect((await credentialHold(app, "owner", kind)).state).toBe("expired");
  expect(await credentialWaits(app, "owner", kind)).toHaveLength(1);
  // The plugin can already finish while its one notification is still being written.
  await expect.poll(async () => (await cards()).map((c) => c.title), { timeout: 5_000 }).toEqual(["omem 正在为你登录 示例授权"]);
  expect((await cards())[0]!.link).toBe("https://auth.example.test/device?state=fixture");
  await finishLogin();
  const said = async () => (await one<{ text: string }>(app.db, "select text from messages where conversation_id = ? and text like '[授权]%'", thread.id))?.text ?? "";
  // The first turn loads the inbox and the runner: allow for it.
  await expect.poll(said, { timeout: 15_000 }).toMatch(/^\[授权\] .*已完成示例授权登录/);
  expect(await credentialWaits(app, "owner", kind)).toHaveLength(0);
  // The same recovery may have been steered into the original run instead of starting a new one.
  expect(await alreadyResumed(app, "owner", kind, r.id, "owner")).toBe(true);
  const again = await credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: JSON.stringify({ error: { code: "AUTH_REQUIRED" } }) });
  expect(again.notice).toContain("已停止自动续跑");
  expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in");
  expect(await credentialWaits(app, "owner", kind)).toHaveLength(0);
  expect(await credentialReady(app, "owner", kind, "示例授权")).toBe(0);
  await addMessage(app, thread.id, "user", "凭据已修好，再查一次");
  expect(await waitForCredential(app, "owner", kind, r.id, "owner")).toBe(true);
});

it("撤销一项等待不影响同凭据的其他会话，已取消运行遇到授权回调也不续跑", async () => {
  const runs = await seqMap([1, 2], async n => {
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: `查记录${n}`, input: { conversationId: thread.id } });
    expect(await waitForCredential(app, "owner", kind, r.id, "owner")).toBe(true);
    await run(app.db, "update runs set status='cancelled' where id=?", r.id);
    return r;
  });
  expect(await cancelCredentialWaits(app, runs[0]!.id)).toBe(1);
  expect(await cancelCredentialWaits(app, runs[0]!.id)).toBe(0);
  expect((await credentialWaits(app, "owner", kind)).map(w => w.runId)).toEqual([runs[1]!.id]);
  expect(await credentialReady(app, "owner", kind, "示例授权")).toBe(0);
  expect(await waitForCredential(app, "owner", kind, runs[1]!.id, "owner")).toBe(false);
  expect(await all(app.db, "select id from messages where role='user'")).toEqual([]);
});

it("命令报过期后，只读本机文件的检查看到的还是同一份登录就不改回有效；换了新登录才接着做", async () => {
  const expiresAt = Date.now() + 30 * 86400_000;
  check.mockResolvedValue({ state: "ok", user: "owner@example.test", expiresAt });
  await checkCredential(app, "owner", kind);
  expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in");
  // A rule's run: no conversation to go on with, so only the reminder (whose link starts the login on the account page).
  check.mockResolvedValueOnce({ state: "expired", user: "owner@example.test", expiresAt });
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "定时查询", input: {} });
  await credentialOutcome(app, "owner", r.id, { command: "acme", args: ["query"], code: 1, output: JSON.stringify({ error: { code: "AUTH_REQUIRED" } }) });
  expect((await cards()).at(-1)).toMatchObject({ title: "示例授权 登录过期了", link: "#/account?login=sample%3Asso" });
  expect(await credentialWaits(app, "owner", kind)).toHaveLength(0);
  await run(app.db, "update credential_holds set check_day = '' where user_id = 'owner'");
  await checkCredential(app, "owner", kind);
  expect((await credentialHold(app, "owner", kind)).state).toBe("expired");
  // Logged in again outside omem: the renewal date on disk moved.
  check.mockResolvedValue({ state: "ok", user: "owner@example.test", expiresAt: expiresAt + 3600_000 });
  await checkCredential(app, "owner", kind);
  expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in");
});

it("工具自己续签短期令牌时，检查给 expiresAt: null：清掉旧的到期时间，不提醒到期、也不按日期判过期", async () => {
  check.mockResolvedValue({ state: "ok", user: "owner@example.test", expiresAt: Date.now() + 3600_000 });
  await checkCredential(app, "owner", kind);
  expect((await credentialHold(app, "owner", kind)).expiresAt).toBeDefined();
  await run(app.db, "update credential_holds set check_day = '' where user_id = 'owner'");
  check.mockResolvedValue({ state: "ok", user: "owner@example.test", expiresAt: null });
  await checkCredential(app, "owner", kind);
  expect(await credentialHold(app, "owner", kind)).toMatchObject({ state: "logged-in", expiresAt: undefined });
  expect((await cards()).filter((c) => c.title.includes("三天内到期")).length).toBeLessThanOrEqual(1);
});
