import { seqMap } from "../../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { createSession, SESSION_COOKIE } from "../../../../src/kernel/identity/login/sessions.ts";
import { closeVault, connectionSecrets, listConnections } from "../../../../src/kernel/identity/vault.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { allCredentials, answerCredentialInput, credentialHold, credentialLoginPending, logoutCredential, myCredentials, registerCredential, startCredentialLogin, stopCredentialLogins } from "../../../../src/kernel/agent/credentials/credentials.ts";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { testApp } from "../../../helpers.ts";

// A login that asks the person: which way, then (for one of them) a secret pasted on the account page.
const TOKEN = "fixture-pasted-token-7f3a";
const posixIt = it.skipIf(process.platform === "win32");
let app: App;
let undo: (() => void)[];
beforeEach(async () => {
  app = await testApp(); undo = [];
  await createUser(app, { id: "ann", name: "成员 A" }); await createUser(app, { id: "bob", name: "成员 B" });
  setSandboxSupportForTests({ ok: true, bwrap: "/missing-fixture-bwrap" });
});
afterEach(async () => {
  stopCredentialLogins(); for (const fn of undo) fn();
  await until(() => !credentialLoginPending(app, "ann", kind));
  closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  setSandboxSupportForTests(undefined);
});

const kind = "sample:asker";
let seen: { method?: string; token?: string; error?: string };
async function add(overrides: Partial<CredentialDef> = {}) {
  seen = {};
  const def: CredentialDef = { id: "asker", name: "示例问答登录", provides: { commands: [{ name: "sampletool" }] },
    async login(ctx, show) {
      try {
        const method = await show({ input: { label: "用哪种方式", choices: [{ value: "key", label: "密钥" }, { value: "token", label: "令牌", hint: "在网页上创建" }] } });
        seen.method = method;
        if (method === "key") {
          show({ url: "https://keys.example.test/settings", text: "ssh-ed25519 AAAAfixture omem" });
          return { user: "key-user" };
        }
        const token = await show({ url: "https://keys.example.test/tokens", input: { label: "访问令牌", secret: true, placeholder: "粘贴令牌" } });
        seen.token = token;
        await ctx.secret.set(token);
        return { user: "token-user" };
      } catch (e) { seen.error = (e as Error).message; throw e; }
    },
    ...overrides,
  };
  undo.push(await registerCredential("sample", def, () => ({}), app));
  return def;
}
async function until(fn: () => boolean | Promise<boolean>) { for (let i = 0; i < 400; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 5)); } throw new Error("状态未更新"); }
const question = async (user = "ann") => (await myCredentials(app, user)).credentials.find(c => c.kind === kind)!.input;

it("登录可以在账号页问人：选一项、填秘密；答案只给插件，只收一次，不进库、通知和接口", async () => {
  await add();
  app.config.webUrl = "https://omem.example.test";
  // The first step is a question on the page: the reply points there, not to another site.
  expect(await startCredentialLogin(app, "ann", kind)).toEqual({ url: "https://omem.example.test/#/account?login=sample%3Aasker", page: true });
  const pick = (await question())!;
  expect(pick).toMatchObject({ label: "用哪种方式", secret: false, choices: [{ value: "key" }, { value: "token" }] });
  // Someone else's login has no such question; a choice not offered is refused.
  expect(() => answerCredentialInput(app, "bob", kind, pick.id, "token")).toThrow(/已经过去|已经结束/);
  expect(() => answerCredentialInput(app, "ann", kind, pick.id, "other")).toThrow(/要选页面上给的一项/);
  answerCredentialInput(app, "ann", kind, pick.id, "token");
  // Taken once: the same question cannot be answered again.
  expect(() => answerCredentialInput(app, "ann", kind, pick.id, "token")).toThrow(/已经过去/);
  await until(async () => (await question())?.secret === true);
  const ask = (await question())!;
  expect(ask).toMatchObject({ label: "访问令牌", placeholder: "粘贴令牌" });
  expect((await myCredentials(app, "ann")).credentials.find(c => c.kind === kind)).toMatchObject({ url: "https://keys.example.test/tokens", state: "logging-in" });
  // The Feishu private chat got a link to the account page, never the question or the official page.
  const asked = await all<{ link: string | null; body: string }>(app.db, "select link, body from notifications where user_id='ann'");
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every(n => n.link === "#/account?login=sample%3Aasker" && n.body.includes("账号页"))).toBe(true);
  // The owner's overview of everybody's logins carries neither the link nor the question.
  expect(JSON.stringify(await allCredentials(app))).not.toContain(ask.id);
  expect(() => answerCredentialInput(app, "ann", kind, ask.id, "two\nlines")).toThrow(/一行/);
  answerCredentialInput(app, "ann", kind, ask.id, `  ${TOKEN}\n`.trimEnd());
  await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
  expect(seen).toEqual({ method: "token", token: TOKEN });
  // Only where the plugin itself put it (its vault secret), nowhere else omem writes.
  const c = (await listConnections(app, "ann")).find(c => c.provider === "credential:" + kind)!;
  expect((await connectionSecrets(app, c.id))?.accessToken).toBe(TOKEN);
  const tables = await all<{ name: string }>(app.db, "select name from sqlite_master where type='table' and name not like 'sqlite_%'");
  // The vault keeps it encrypted, apart from the database: no table holds it in the clear.
  const contents = await seqMap(tables, async t => {
    // 外部库还含有驱动自己的表，翻译器没有这些表的 * 列清单。
    const columns = await all<{ name: string }>(app.db, `select name from pragma_table_info('${t.name}')`);
    return JSON.stringify(await all(app.db, `select ${columns.map(c => `"${c.name}"`).join(",")} from "${t.name}"`));
  });
  expect(contents.join("\n")).not.toContain(TOKEN);
  expect(JSON.stringify(await myCredentials(app, "ann"))).not.toContain(TOKEN);
});

posixIt("一步里有要复制的文字时也在账号页做；问题随登录结束失效，插件等着的答案拿到的是失败", async () => {
  await add();
  await startCredentialLogin(app, "ann", kind);
  const pick = (await question())!;
  answerCredentialInput(app, "ann", kind, pick.id, "key");
  await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
  await until(() => !credentialLoginPending(app, "ann", kind));
  expect(seen.method).toBe("key");
  // A second login, stopped while it waits: the question goes with it, and the plugin's wait ends.
  void startCredentialLogin(app, "ann", kind).catch(() => {});
  await until(async () => !!await question());
  const left = (await question())!;
  await logoutCredential(app, "ann", kind);
  await until(() => !!seen.error);
  expect(seen.error).toMatch(/登录已结束/);
  expect(await question()).toBeUndefined();
  expect(() => answerCredentialInput(app, "ann", kind, left.id, "token")).toThrow(/已经结束/);
});

posixIt("答案只能从本人的网页会话提交：令牌（含本人的）不行，别人的会话碰不到他的登录", async () => {
  const origin = "https://login.example.test";
  await add({ provides: { browser: { origin, session: async () => ({ subject: "ann", cookies: [{ name: "sid", value: TOKEN }] }) } } });
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const session = async (user: string) => ({ cookie: `${SESSION_COOKIE}=${(await createSession(app, user, { via: "lark" })).token}` });
    const url = `/api/credentials/${kind}/login/input`;
    expect((await server.inject({ method: "POST", url: `/api/credentials/${kind}/login`, headers: await session("ann") })).statusCode).toBe(200);
    const pick = (await question())!;
    const byToken = await server.inject({ method: "POST", url, headers: { authorization: "Bearer " + await createApiToken(app, "ann") }, payload: { id: pick.id, value: "token" } });
    expect(byToken.statusCode).toBe(403);
    const byOther = await server.inject({ method: "POST", url, headers: await session("bob"), payload: { id: pick.id, value: "token" } });
    expect(byOther.statusCode).toBe(409);
    expect((await server.inject({ method: "POST", url, headers: await session("ann"), payload: { id: pick.id, value: "token" } })).json()).toEqual({ ok: true });
    await until(async () => (await question())?.secret === true);
    const ask = (await question())!;
    const wrong = await server.inject({ method: "POST", url, headers: await session("ann"), payload: { id: "stale", value: TOKEN } });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.body).not.toContain(TOKEN);
    expect((await server.inject({ method: "POST", url, headers: await session("ann"), payload: { id: ask.id, value: TOKEN } })).statusCode).toBe(200);
    await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
    expect(seen.token).toBe(TOKEN);
    const browser = (headers: Record<string, string>, payload: object = { action: "allow", origin }) =>
      server.inject({ method: "PUT", url: "/api/credentials/" + kind + "/browser", headers, payload });
    expect((await browser({ authorization: "Bearer " + await createApiToken(app, "ann") })).statusCode).toBe(403);
    expect((await browser(await session("owner"))).statusCode).toBe(403);
    expect((await browser(await session("bob"), { action: "allow", origin, userId: "ann" })).statusCode).toBe(400);
    expect((await browser(await session("ann"), { action: "allow", origin: "https://other.example.test" })).statusCode).toBe(403);
    const read = await server.inject({ url: "/api/credentials", headers: await session("ann") });
    expect(read.json().credentials.find((c: CredentialDef & { kind: string }) => c.kind === kind).browser.enabled).toBe(false);
    expect((await browser(await session("ann"))).json()).toEqual({ enabled: true });
    expect((await server.inject({ url: "/api/credentials", headers: await session("ann") })).body).not.toContain(TOKEN);
  } finally { await server.close(); }
});

posixIt("只给链接的旧写法照旧：回复带链接和验证码，飞书卡片直接打开官方页", async () => {
  await add({ async login(_ctx, show) {
    show({ url: "https://auth.example.test/device", code: "TEST-1" });
    await new Promise(r => setTimeout(r, 20));
    return { user: "demo" };
  } });
  expect(await startCredentialLogin(app, "ann", kind)).toEqual({ url: "https://auth.example.test/device", code: "TEST-1" });
  expect(await all(app.db, "select link, body from notifications where user_id='ann'")).toEqual([
    { link: "https://auth.example.test/device", body: expect.stringContaining("验证码 TEST-1") }]);
  await until(async () => (await credentialHold(app, "ann", kind)).state === "logged-in");
});
