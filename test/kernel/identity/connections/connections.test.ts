import { seqMap } from "../../../../src/core/seq.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { accessToken, disconnect, renewConnections } from "../../../../src/kernel/identity/connections/connections.ts";
import { grantedFeatures, scopesFor } from "../../../../src/kernel/identity/features.ts";
import { larkProvider } from "../../../../src/adapters/channels/lark/auth/lark.ts";
import { asLarkUser, larkCliAs } from "../../../../src/adapters/channels/lark/auth/lark-user.ts";
import { asOwner } from "../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { personalLibrary } from "../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { findConnection, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { larkCli, LarkScopeError, setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { captureSpace } from "../../../../src/kernel/identity/capture-space.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome, testLarkConfig } from "../../../helpers.ts";

let refreshCalls = 0;
let flakyCalls = 0;
const notSent = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  if (u.endsWith("/open-apis/authen/v2/oauth/token")) {
    const b = JSON.parse(String(init?.body));
    // The connection never got made: every time, or only the first time.
    if (b.code === "c_down") throw notSent();
    if (b.code === "c_flaky" && flakyCalls++ === 0) throw notSent();
    if (b.grant_type === "refresh_token") {
      refreshCalls++;
      // As Feishu answers (checked with a made-up token): OAuth's invalid_grant with its own code.
      if (b.refresh_token === "rt_dead") return new Response(JSON.stringify({ error: "invalid_grant", error_description: "The refresh token provided is invalid.", code: 20026 }), { status: 400 });
      if (b.refresh_token === "rt_flaky") return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      await new Promise((r) => setTimeout(r, 30));
      return new Response(JSON.stringify({ code: 0, access_token: `at_new${refreshCalls}`, refresh_token: `rt_new${refreshCalls}`, expires_in: 7200, refresh_token_expires_in: 604800, scope: "offline_access" }));
    }
    return new Response(JSON.stringify({ code: 0, access_token: "at_ann", refresh_token: "rt_ann", expires_in: 7200, refresh_token_expires_in: 604800, scope: "offline_access im:chat:read im:message:readonly" }));
  }
  if (u.endsWith("/open-apis/authen/v1/user_info")) return new Response(JSON.stringify({ code: 0, data: { open_id: "ou_ann", union_id: "on_ann", name: "小安", tenant_key: "t1" } }));
  return new Response("not found", { status: 404 });
}) as typeof fetch);

describe("connections", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-conn-"));
  process.env.OMEM_TEST_LARK_SECRET2 = "test-secret";
  writeFileSync(join(home, "config.json"), JSON.stringify({
    webUrl: "http://omem.test",
    lark: { appId: "cli_test", appSecretEnv: "OMEM_TEST_LARK_SECRET2", ownerOpenId: "ou_owner" },
    auth: { enabled: true },
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    setLarkCliForTests(null);
    await releaseAll();
    await server.close();
  });
  const base = app.baseUrl!;
  await createUser(app, { name: "小安", id: "ann" });
  await linkIdentity(app, "ann", "lark", "ou_ann");
  const remote = (path: string, init: RequestInit & { cookie?: string } = {}) =>
    fetch(base + path, { redirect: "manual", ...init, headers: { "x-forwarded-for": "203.0.113.9", ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.headers as Record<string, string>) } });

  it("keeps tokens encrypted, outside the main database", async () => {
    await storeConnection(app, { userId: "owner", provider: "test", accountId: "x", accountName: "x", scopes: [], accessToken: "secret-access-token", refreshToken: "secret-refresh-token", expiresIn: 3600 });
    const raw = readFileSync(join(home, "secrets", "vault.db"));
    expect(raw.includes(Buffer.from("secret-access-token"))).toBe(false);
    expect(await one(app.db, "select name from sqlite_master where name = 'connections'")).toBeUndefined();
  });

  it("connects a feature: just its scopes on the authorization page, the tokens kept", async () => {
    // Log in first (no scopes: nothing kept).
    const start = await remote("/api/auth/lark/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cb = await remote(`/api/auth/lark/callback?code=c&state=${state}`);
    const cookie = /omem_sid=([^;]+)/.exec(cb.headers.get("set-cookie") ?? "")![1];
    expect(await findConnection(app, "ann", "lark")).not.toBeNull(); // the fake token brings scopes, so it is kept

    const connect = await remote("/api/auth/lark/start?purpose=connect&features=messages", { cookie: `omem_sid=${cookie}` });
    const to = new URL(connect.headers.get("location")!);
    expect(to.search).not.toContain("+");
    const asked = to.searchParams.get("scope")!.split(" ");
    expect(asked).toEqual(expect.arrayContaining([...scopesFor("lark", ["messages"])]));
    expect(asked).toContain("offline_access");
    expect(asked).not.toContain("docx:document:write_only");
    const back = await remote(`/api/auth/lark/callback?code=c2&state=${to.searchParams.get("state")}`, { cookie: `omem_sid=${cookie}` });
    expect(decodeURIComponent(new URL(back.headers.get("location")!).hash)).toBe("#/account?connected=lark");
    // A connection that could not be made once is tried again; one that stays down goes back to the
    // account page (not the login page) and says which host and why.
    const again = await remote("/api/auth/lark/start?purpose=connect&features=messages", { cookie: `omem_sid=${cookie}` });
    const flaky = await remote(`/api/auth/lark/callback?code=c_flaky&state=${new URL(again.headers.get("location")!).searchParams.get("state")}`, { cookie: `omem_sid=${cookie}` });
    expect(decodeURIComponent(new URL(flaky.headers.get("location")!).hash)).toBe("#/account?connected=lark");
    expect(flakyCalls).toBe(2);
    const down = await remote("/api/auth/lark/start?purpose=connect&features=messages", { cookie: `omem_sid=${cookie}` });
    const failed = decodeURIComponent(new URL((await remote(`/api/auth/lark/callback?code=c_down&state=${new URL(down.headers.get("location")!).searchParams.get("state")}`, { cookie: `omem_sid=${cookie}` })).headers.get("location")!).hash);
    expect(failed).toMatch(/^#\/account\?error=连不上 \S+（ECONNREFUSED/);
    const list = await (await remote("/api/auth/connections", { cookie: `omem_sid=${cookie}` })).json();
    const lark = list.connections.find((c: { provider: string }) => c.provider === "lark");
    expect(lark.background).toBe(true);
    expect(lark.features.find((f: { id: string }) => f.id === "messages").on).toBe(false); // the fake grants only two of its scopes
    expect(lark.scopes).toEqual(expect.arrayContaining(["offline_access", "im:chat:read"]));
    // A viewer may not connect platforms.
    const { setUserRole } = await import("../../../../src/core/users.ts");
    await setUserRole(app, "ann", "viewer");
    const refused = await remote("/api/auth/lark/start?purpose=connect&features=docs", { cookie: `omem_sid=${cookie}` });
    expect(decodeURIComponent(new URL(refused.headers.get("location")!).hash)).toMatch(/^#\/account\?error=/);
    await setUserRole(app, "ann", "member");
  });

  it("refreshes a token about to run out, once for calls at the same time", async () => {
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: ["offline_access"], accessToken: "at_old", refreshToken: "rt_ok", expiresIn: 60, refreshExpiresIn: 604800 });
    refreshCalls = 0;
    const [a, b] = await Promise.all([accessToken(app, "ann", "lark"), accessToken(app, "ann", "lark")]);
    expect(a).toBe("at_new1");
    expect(b).toBe("at_new1");
    expect(refreshCalls).toBe(1);
    expect(await accessToken(app, "ann", "lark")).toBe("at_new1");
  });

  it("the peer command `connections` lists without tokens and checks a refresh against Feishu", async () => {
    const { runPeerCommand } = await import("../../../../src/kernel/peers/peer-exec.ts");
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["calendar"]), accessToken: "at_old", refreshToken: "rt_ok", expiresIn: 60, refreshExpiresIn: 604800 });
    const list = (await runPeerCommand(app, "connections", {})) as any;
    const ann = list.connections.find((c: { user: string }) => c.user === "ann");
    expect(ann).toMatchObject({ provider: "lark", status: "active", background: true });
    expect(ann.usable).toContain("calendar");
    expect(JSON.stringify(list)).not.toMatch(/at_old|rt_ok/);
    const checked = (await runPeerCommand(app, "connections", { check: "ann" })) as any;
    expect(checked.refreshed).toBe(true);
    expect(checked.whoami).toEqual({ name: "小安", sameAccount: true });
    expect(Date.parse(checked.after.expiresAt)).toBeGreaterThan(Date.parse(checked.before.expiresAt));
    expect(JSON.stringify(checked)).not.toMatch(/at_new|rt_new/);
    // Still fresh: no second refresh.
    expect(((await runPeerCommand(app, "connections", { check: "ann" })) as any).refreshed).toBe(false);
    await expect(runPeerCommand(app, "connections", { check: "nobody" })).rejects.toThrow(/没有连接/);
    await expect(runPeerCommand(app, "connections", { check: "../x" })).rejects.toThrow();
  });

  it("asks for the features ticked on the login page, and for nothing else without them", async () => {
    // Only what recognizes an account made ahead of time: the email; the enterprise email's scope only when the app has it.
    const { larkProvider } = await import("../../../../src/adapters/channels/lark/auth/lark.ts");
    const real = larkProvider.grantedScopes;
    larkProvider.grantedScopes = async () => new Set(["contact:user.email:readonly"]);
    const plain = new URL((await remote("/api/auth/lark/start")).headers.get("location")!);
    expect(plain.searchParams.get("scope")!.split(" ").sort()).toEqual(["contact:user.email:readonly"]);
    larkProvider.grantedScopes = async () => new Set(["contact:user.email:readonly", "contact:user.employee:readonly"]);
    const both = new URL((await remote("/api/auth/lark/start")).headers.get("location")!);
    expect(both.searchParams.get("scope")!.split(" ").sort()).toEqual(["contact:user.email:readonly", "contact:user.employee:readonly"]);
    // The app's scopes cannot be read: the optional one is left out rather than risk a refused login.
    larkProvider.grantedScopes = async () => null;
    expect(new URL((await remote("/api/auth/lark/start")).headers.get("location")!).searchParams.get("scope")).toBe("contact:user.email:readonly");
    const ticked = new URL((await remote("/api/auth/lark/start?features=calendar")).headers.get("location")!);
    const asked = ticked.searchParams.get("scope")!.split(" ");
    expect(asked).toEqual(expect.arrayContaining([...scopesFor("lark", ["calendar"])]));
    expect(asked).toContain("offline_access");
    expect(asked).not.toContain("im:message:readonly");
    const docs = new URL((await remote("/api/auth/lark/start?features=docs")).headers.get("location")!);
    const originalDocScopes = ["docx:document:readonly", "docs:document.content:read", "wiki:node:read", "wiki:wiki:readonly", "drive:file:download"];
    expect(docs.searchParams.get("scope")!.split(" ").sort()).toEqual([
      ...originalDocScopes, "search:docs:read", "wiki:node:retrieve", "wiki:space:retrieve", "wiki:space:read", "space:document:retrieve", "drive:drive.metadata:readonly",
      "docs:document.media:download", "board:whiteboard:node:read", "docs:permission.member:auth", "docs:document.comment:read", "offline_access", "contact:user.email:readonly",
    ].sort());
    expect(grantedFeatures("lark", originalDocScopes)).not.toContain("docs");
    expect(grantedFeatures("lark", [...originalDocScopes, "search:docs:read"])).toContain("docs");
    const write = new URL((await remote("/api/auth/lark/start?features=doc-write")).headers.get("location")!);
    expect(write.searchParams.get("scope")!.split(" ").sort()).toEqual([
      "docx:document:readonly", "wiki:node:read", "wiki:node:retrieve", "wiki:space:read", "drive:drive.metadata:readonly",
      "docx:document:create", "docx:document:write_only", "docs:document.media:upload", "wiki:node:create", "wiki:node:move", "wiki:node:copy", "space:document:move",
      "docs:document.comment:create", "docs:document.comment:update",
      "offline_access", "contact:user.email:readonly",
    ].sort());
    // The login page lists what can be ticked (background access comes along, not listed).
    const session = await (await remote("/api/auth/session")).json();
    expect(session.login.providers[0].features.map((f: { id: string }) => f.id)).toEqual(expect.arrayContaining(["messages", "calendar"]));
    expect(session.login.providers[0].features.map((f: { id: string }) => f.id)).not.toContain("offline");
    larkProvider.grantedScopes = real;
  });

  it("登录页勾的“存进 omem”在授权回来时生效，只改勾了功能的那几项；读过的文档关掉后不再搜", async () => {
    const { pollMembers } = await import("../../../../src/adapters/channels/lark/lark-member-capture.ts");
    const { findUser, updateUser } = await import("../../../../src/core/users.ts");
    const original = (await findUser(app, "ann"))?.settings.larkCapture;
    const login = await remote("/api/auth/lark/start?features=messages,docs&capture=group");
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    await remote(`/api/auth/lark/callback?code=c&state=${state}`);
    const before = (await findUser(app, "ann"))!.settings.larkCapture;
    onTestFinished(async () => {
      await updateUser(app, "ann", { settings: { larkCapture: original ?? {} } });
      await run(app.db, "delete from kv where key like 'lark_recent_doc%' or key in ('lark_calendar_at:ann', 'lark_minutes_at:ann')");
      await disconnect(app, "ann", "lark");
    });
    expect(before).toMatchObject({ group: true, docs: false });
    expect(before?.p2p).toBeUndefined();
    expect(await one(app.db, "select 1 from kv where key = ?", `auth_capture:${state}`)).toBeUndefined();
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["docs"]), accessToken: "at_ann6", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const calls: string[][] = [];
    setLarkCliForTests(async (args) => {
      if (args.includes("--help")) return "Risk: read";
      calls.push(args);
      return { ok: true, data: { results: [], has_more: false } };
    });
    await pollMembers(app);
    expect(calls.some((a) => a.includes("+search"))).toBe(false);
    await updateUser(app, "ann", { settings: { larkCapture: { ...before, docs: true } } });
    await pollMembers(app);
    expect(calls.some((a) => a.includes("+search"))).toBe(true);
  });

  it("does not use a feature turned off in omem, though Feishu still grants it; nor an account waiting for approval", async () => {
    const { pollMembers } = await import("../../../../src/adapters/channels/lark/lark-member-capture.ts");
    const { callTool } = await import("../../../../src/agents/tools.ts");
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "calendar"]), accessToken: "at_ann5", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    await createUser(app, { name: "小波", id: "bob", status: "pending" });
    await storeConnection(app, { userId: "bob", provider: "lark", accountId: "on_bob", accountName: "小波", scopes: scopesFor("lark", ["messages"]), accessToken: "at_bob", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const calls: { args: string[]; as?: string }[] = [];
    setLarkCliForTests(async (args, _cwd, as) => {
      if (args.includes("--help")) return "Risk: read";
      calls.push({ args, as });
      return { ok: true, data: { chats: [], events: [] } };
    });
    // Turned off through the account page's switch.
    const login = await remote("/api/auth/lark/start");
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const cookie = `omem_sid=${/omem_sid=([^;]+)/.exec((await remote(`/api/auth/lark/callback?code=c&state=${state}`)).headers.get("set-cookie") ?? "")![1]}`;
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "calendar"]), accessToken: "at_ann5", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const off = await remote("/api/auth/connections/lark/features/messages", { method: "PUT", cookie, headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ on: false }) });
    expect(off.status).toBe(200);
    const messages = (await off.json()).connections[0].features.find((f: { id: string }) => f.id === "messages");
    expect(messages).toMatchObject({ on: true, paused: true });
    onTestFinished(async () => {
      await disconnect(app, "ann", "lark");
      await run(app.db, "delete from kv where key in ('lark_calendar_at:ann', 'lark_minutes_at:ann')");
    });
    await pollMembers(app);
    expect(calls.some((c) => c.as === "ann" && c.args.includes("+chat-list"))).toBe(false);
    expect(calls.some((c) => c.as === "ann" && c.args.includes("+agenda"))).toBe(true); // calendar is still on
    expect(calls.some((c) => c.as === "bob")).toBe(false); // waiting for approval: nothing read as them
    const ctx = { app, runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent" as const, userId: "ann", larkChats: [] };
    const refused = await callTool(ctx, "lark_read", { command: ["im", "+chat-list"] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("关掉了「群聊消息」");
    expect((await callTool(ctx, "lark_read", { command: ["calendar", "+agenda"] })).isError).toBe(false);
    // Back on: used again at once.
    await remote("/api/auth/connections/lark/features/messages", { method: "PUT", cookie, headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ on: true }) });
    expect((await callTool(ctx, "lark_read", { command: ["im", "+chat-list"] })).isError).toBe(false);
    expect((await remote("/api/auth/connections/lark/features/offline", { method: "PUT", cookie, headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ on: false }) })).status).toBe(400);
  });

  it("asks the person to authorize again when refreshing fails, and tells them once", async () => {
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: [], accessToken: "at_old", refreshToken: "rt_dead", expiresIn: 60, refreshExpiresIn: 3600 });
    await expect(accessToken(app, "ann", "lark")).rejects.toThrow(/重新授权/);
    await expect(accessToken(app, "ann", "lark")).rejects.toThrow(/重新授权/);
    expect((await findConnection(app, "ann", "lark"))!.status).toBe("expired");
    expect((await one<{ n: number }>(app.db, "select count(*) n from notifications where user_id = 'ann' and title like '%重新授权%'"))!.n).toBe(1);
    expect((await renewConnections(app)).lost).toBe(0); // expired ones are not retried
  });

  it("keeps the connection when refreshing fails for another reason, and tries again later", async () => {
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: [], accessToken: "at_old", refreshToken: "rt_flaky", expiresIn: 60, refreshExpiresIn: 3600 });
    const before = (await one<{ n: number }>(app.db, "select count(*) n from notifications where user_id = 'ann'"))!.n;
    await expect(accessToken(app, "ann", "lark")).rejects.toThrow(/稍后再试/);
    expect((await findConnection(app, "ann", "lark"))!.status).toBe("active");
    expect((await renewConnections(app)).lost).toBe(0);
    expect((await findConnection(app, "ann", "lark"))!.status).toBe("active");
    expect((await one<{ n: number }>(app.db, "select count(*) n from notifications where user_id = 'ann'"))!.n).toBe(before);
  });

  it("runs lark-cli with the person's own token, never the owner's login in their place", async () => {
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: ["im:chat:read"], accessToken: "at_ann2", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const seen: (string | undefined)[] = [];
    setLarkCliForTests(async (args, _cwd, as) => {
      seen.push(as);
      if (args.includes("+chat-list")) throw new LarkScopeError(["im:chat:read:extra"], "缺少权限");
      return { ok: true, data: {} };
    });
    await larkCliAs(app, "ann", ["im", "+messages-search", "--as", "user"]);
    await larkCliAs(app, "owner", ["im", "+messages-search", "--as", "user"]);
    expect(seen).toEqual(["ann", undefined]);
    await createUser(app, { name: "小陈", id: "chen" });
    await expect(larkCliAs(app, "chen", ["im", "+messages-search"])).rejects.toThrow(/还没有连接飞书/);
    await expect(asLarkUser(app, "ann", () => asOwner(app, "读消息", () => larkCli(["im", "+chat-list", "--as", "user"])))).rejects.toThrow(/授权链接：http:\/\/omem\.test\/#\/login\?provider=lark&scopes=im%3Achat%3Aread%3Aextra/);
    const n = (await one<{ link: string }>(app.db, "select link from notifications where user_id = 'ann' order by rowid desc limit 1"))!;
    expect(n.link).toBe("http://omem.test/#/login?provider=lark&scopes=im%3Achat%3Aread%3Aextra");
    // Everything inside a person's context runs as them, and caches stay per person.
    setLarkCliForTests(async (args, _cwd, as) => (args.includes("spaces") ? { ok: true, data: { space: { space_id: as ? `lib_${as}` : "lib_owner" } } } : { ok: true }));
    expect(await personalLibrary(app)).toBe("lib_owner");
    expect(await asLarkUser(app, "ann", () => personalLibrary(app))).toBe("lib_ann");
  });

  it("runs a member's tool calls on Feishu as the member", async () => {
    const { callTool, contextToolNames, issueToolToken, toolContextForToken } = await import("../../../../src/agents/tools.ts");
    const seen: (string | undefined)[] = [];
    setLarkCliForTests(async (args, _cwd, as) => {
      if (args.includes("--help")) return "Risk: read";
      seen.push(as);
      return { ok: true, data: { chats: [] } };
    });
    const ctx = async (user: string) => (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: `personal-${user}`, spaces: null, tools: null, actor: "agent", userId: user, larkChats: [] })))!;
    await createUser(app, { name: "小周", id: "zhou" });
    const refused = await callTool(await ctx("zhou"), "lark_read", { command: ["im", "+chat-list"] });
    expect(refused.text).toMatch(/还没有连接飞书/);
    expect(refused.text).toContain("http://omem.test/#/login?provider=lark&features=messages");
    expect(seen).toEqual([]);
    await storeConnection(app, { userId: "zhou", provider: "lark", accountId: "on_zhou", accountName: "小周", scopes: scopesFor("lark", ["messages", "docs", "doc-write"]), accessToken: "at_zhou", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const member = await ctx("zhou");
    const directory = await contextToolNames(member);
    await createUser(app, { name: "观察者", id: "observer", role: "observer" });
    const limited = await ctx("observer");
    const limitedDirectory = await contextToolNames(limited);
    // lark_write too: on the member's own connection, his own files directly and the rest after he approves.
    for (const name of ["lark_read", "lark_write", "lark_doc_fetch", "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy",
      "lark_doc_authorize", "list_lark_chats", "set_lark_capture_policy", "set_lark_subscription"]) {
      expect(directory.has(name)).toBe(true);
      expect(limitedDirectory.has(name)).toBe(false);
      expect(await callTool(limited, name, {})).toMatchObject({ deniedCapability: "connector.use" });
    }
    // A member may ask for people to be added (the owner approves on a card): test/adapters/channels/lark/lark-invite.test.ts.
    expect(directory.has("lark_invite")).toBe(true);
    expect(directory.has("set_lark_backfill")).toBe(false);
    expect(await callTool(member, "set_lark_backfill", {})).toMatchObject({ isError: true, deniedCapability: "lark.backfill" });
    const doc = "https://tenant.larkoffice.com/docx/abc";
    for (const name of ["lark_doc_fetch", "lark_doc_update"]) {
      const result = await callTool(member, name, { doc, identity: "bot", command: "append", content: "进度" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("自己的飞书连接");
    }
    for (const user of ["zhou", "owner"]) {
      expect((await callTool(await ctx(user), "lark_read", { command: ["im", "+chat-list"] })).isError).toBe(false);
    }
    expect(seen).toEqual(["zhou", undefined]);
  });

  it("checks Drive document ownership and asks the member to approve shared edits", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const ctx = { app, runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent" as const, userId: "ann", larkChats: [] };
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["docs", "doc-write"]), accessToken: "at_ann", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const writes: string[] = [];
    setLarkCliForTests(async (args, _cwd, as) => {
      expect(as).toBe("ann");
      if (args.includes("+node-get")) throw new Error("131014 not mounted in wiki");
      if (args.includes("batch_query")) {
        const { request_docs } = JSON.parse(args[args.indexOf("--data") + 1]);
        return { data: { metas: [{ owner_id: request_docs[0].doc_token === "Mine" ? "ou_ann" : "ou_owner" }] } };
      }
      if (args.includes("+update")) writes.push(args[args.indexOf("--doc") + 1]);
      return { ok: true, data: {} };
    });
    const edit = (doc: string) => callTool(ctx, "lark_doc_update", { doc, command: "append", content: "进度" });
    const mine = "https://tenant.larkoffice.com/docx/Mine";
    const shared = "https://tenant.larkoffice.com/docx/Shared";
    const waitSeconds = app.config.approvals.waitSeconds;
    app.config.approvals.waitSeconds = 0;
    onTestFinished(() => { app.config.approvals.waitSeconds = waitSeconds; });
    expect((await edit(mine)).text).toContain("已编辑");
    expect((await edit(shared)).text).toContain("批准");
    expect(writes).toEqual([mine]);
    expect(await one(app.db, "select user_id from asks where tool = 'lark_doc_update' and status = 'pending'")).toEqual({ user_id: "ann" });
  });

  it("a member without Feishu gets a link with what is missing ticked; once granted, the conversation goes on by itself", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    await createUser(app, { name: "小吴", id: "wu" });
    const thread = await createThread(app, { spaceId: "personal-wu", channel: "lark", userId: "wu" });
    const r = await createRun(app, { kind: "agent", spaceId: "personal-wu", title: "改文档", input: { conversationId: thread.id }, userId: "wu" });
    const refused = await callTool({ app, runId: r.id, spaceId: "personal-wu", spaces: null, tools: null, actor: "agent", userId: "wu", larkChats: [] }, "lark_doc_update", { doc: "https://tenant.larkoffice.com/docx/abc", command: "append", content: "进度" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("http://omem.test/#/login?provider=lark&features=doc-write");
    expect(refused.text).toContain("自动接着做");
    // Granted something else: still waiting. Granted what was asked: an [授权] turn in that conversation.
    await storeConnection(app, { userId: "wu", provider: "lark", accountId: "on_wu", accountName: "小吴", scopes: scopesFor("lark", ["calendar"]), accessToken: "at_wu", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    await connectionGranted(app, "wu", "lark");
    const said = async () => (await one<{ text: string }>(app.db, "select text from messages where conversation_id = ? and text like '[授权]%'", thread.id))?.text;
    await new Promise((res) => setTimeout(res, 50));
    expect(await said()).toBeUndefined();
    await storeConnection(app, { userId: "wu", provider: "lark", accountId: "on_wu", accountName: "小吴", scopes: scopesFor("lark", ["doc-write"]), accessToken: "at_wu2", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    await connectionGranted(app, "wu", "lark");
    await new Promise((res) => setTimeout(res, 50));
    expect(await said()).toContain("小吴已在飞书完成授权");
    expect(await one(app.db, "select 1 from kv where key = 'connect_wait:wu'")).toBeUndefined();
  });

  it("offers the full sheets feature to a connected member and resumes on the required scope", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const userId = "sheet-reader", spaceId = "personal-sheet-reader";
    await createUser(app, { name: "小许", id: userId });
    const thread = await createThread(app, { spaceId, channel: "lark", userId });
    const r = await createRun(app, { kind: "agent", spaceId, title: "读表格", input: { conversationId: thread.id }, userId });
    const grant = (scopes: string[]) => storeConnection(app, { userId, provider: "lark", accountId: "on_xu", accountName: "小许", scopes, accessToken: "at_xu", refreshToken: "rt_ok", expiresIn: 7200 });
    const missing = "sheets:spreadsheet:read";
    await grant(["offline_access"]);
    setLarkCliForTests(async (args) => {
      if (args.includes("--help")) return "Risk: read";
      throw new LarkScopeError(["sheets:spreadsheet", missing], "缺少权限");
    });
    onTestFinished(() => setLarkCliForTests(null));
    const ctx = { app, runId: r.id, spaceId, spaces: null, tools: null, actor: "agent" as const, userId, larkChats: [] };
    const read = () => callTool(ctx, "lark_read", { command: ["sheets", "+workbook-info", "--spreadsheet-token", "example"] });
    const link = "http://omem.test/#/login?provider=lark&features=sheets";
    for (let i = 0; i < 2; i++) {
      const refused = await read();
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(`授权链接：${link}。`);
    }
    const notices = async () => await all(app.db, "select link from notifications where user_id = ?", userId);
    expect(await notices()).toEqual([{ link }]);
    const login = new URL((await remote(`/api/auth/lark/start?${new URL(link).hash.split("?")[1]}`)).headers.get("location")!);
    expect(login.searchParams.get("scope")!.split(" ").sort()).toEqual([...scopesFor("lark", ["sheets"]), "contact:user.email:readonly"].sort());
    await grant(["base:record:read"]);
    await connectionGranted(app, userId, "lark");
    const pending = () => one(app.db, "select 1 from kv where key = ?", `connect_wait:${userId}`);
    expect(await pending()).toBeDefined();
    await grant([missing]);
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toBeUndefined();
    await expect.poll(() => one(app.db, "select 1 from messages where conversation_id = ? and text like '[授权]%'", thread.id)).toBeDefined();
    expect((await read()).text).toContain(`当前连接已授权 ${missing}`);
    expect(await notices()).toEqual([{ link }]);
  });

  it("uses the relevant member feature for other CLI domains and leaves uncatalogued scopes specific", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { setFeatureOff } = await import("../../../../src/kernel/identity/connections/connections.ts");
    const userId = "cli-reader", spaceId = "personal-cli-reader";
    await createUser(app, { name: "小何", id: userId });
    await storeConnection(app, { userId, provider: "lark", accountId: "on_he", accountName: "小何", scopes: ["offline_access"], accessToken: "at_he", refreshToken: "rt_ok", expiresIn: 7200 });
    let missing: string[];
    setLarkCliForTests(async (args) => {
      if (args.includes("--help")) return "Risk: read";
      throw new LarkScopeError(missing, "缺少权限");
    });
    onTestFinished(() => setLarkCliForTests(null));
    const ctx = { app, runId: null, spaceId, spaces: null, tools: null, actor: "agent" as const, userId, larkChats: [] };
    const read = (command: string[]) => callTool(ctx, "lark_read", { command });
    const cases = [
      { command: ["base", "+record-list"], scopes: ["base:record:read"], query: "features=sheets" },
      { command: ["calendar", "+agenda"], scopes: ["calendar:calendar.event:read"], query: "features=calendar" },
      { command: ["minutes", "+info"], scopes: ["minutes:minutes:readonly"], query: "features=minutes" },
      { command: ["wiki", "+node-get"], scopes: ["wiki:wiki", "wiki:node:read"], query: "features=docs" },
      { command: ["im", "+chat-list"], scopes: ["im:chat:readonly", "im:chat:read"], query: "features=messages" },
      { command: ["im", "+messages-search", "--chat-type=p2p"], scopes: ["im:message:readonly"], query: "features=messages-p2p" },
      { command: ["im", "+messages-mget"], scopes: ["im:message.p2p_msg:get_as_user"], query: "features=messages-p2p" },
      { command: ["im", "+messages-search"], scopes: ["search:message"], query: "scopes=search%3Amessage" },
      { command: ["task", "+list"], scopes: ["task:task:read"], query: "scopes=task%3Atask%3Aread" },
    ];
    for (const { command, scopes, query } of cases) {
      missing = scopes;
      expect((await read(command)).text).toContain(`授权链接：http://omem.test/#/login?provider=lark&${query}。`);
    }
    await setFeatureOff(app, userId, "lark", "messages-p2p", true);
    missing = ["im:message.p2p_msg:get_as_user"];
    const paused = await read(["im", "+messages-mget"]);
    expect(paused.text).toContain("关掉了「单聊消息」");
    expect(paused.text).not.toContain("授权链接");
  });

  it("offers the read-only docs feature for a doc fetch and resumes conversations waiting for it", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const userId = "doc-reader", spaceId = "personal-doc-reader";
    await createUser(app, { name: "小林", id: userId });
    const thread = await createThread(app, { spaceId, channel: "lark", userId });
    const another = await createThread(app, { spaceId, channel: "lark", userId });
    const r = await createRun(app, { kind: "agent", spaceId, title: "读文档", input: { conversationId: thread.id }, userId });
    const grant = (scopes: string[]) => storeConnection(app, { userId, provider: "lark", accountId: "on_lin", accountName: "小林", scopes, accessToken: "at_lin", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    await grant(["offline_access"]);
    let missing = "docx:document";
    setLarkCliForTests(async () => { throw new LarkScopeError([missing], "缺少权限"); });
    onTestFinished(() => setLarkCliForTests(null));
    const read = () => callTool({ app, runId: r.id, spaceId, spaces: null, tools: null, actor: "agent", userId, larkChats: [] }, "lark_doc_fetch", { doc: "https://tenant.larkoffice.com/docx/abc" });
    const link = "http://omem.test/#/login?provider=lark&features=docs";
    for (const scope of ["docx:document", "docx:document:readonly"]) {
      missing = scope;
      const refused = await read();
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(`授权链接：${link}。`);
      expect(refused.text).toContain("文档与知识库");
      expect(await one(app.db, "select link from notifications where user_id = ? order by rowid desc limit 1", userId)).toEqual({ link });
    }
    const key = `connect_wait:${userId}`;
    const pending = async () => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? "[]");
    await run(app.db, "update kv set value = ? where key = ?", JSON.stringify([...await pending(), {
      conversationId: another.id, features: [], scopes: ["docx:document:readonly"], reason: "读取飞书文档", at: new Date().toISOString(),
    }]), key);
    await grant(["docx:document:write_only"]);
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toHaveLength(2);
    await grant(["docx:document:readonly"]);
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toEqual([]);
    await expect.poll(() => seqMap([thread.id, another.id], async (id) => !!await one(app.db, "select 1 from messages where conversation_id = ? and text like '[授权]%'", id))).toEqual([true, true]);
  });

  it("requests only comment read access, even when the CLI names only the old Drive scope", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    const userId = "comment-reader", spaceId = "personal-comment-reader", scope = "docs:document.comment:read";
    const enabled = vi.spyOn(larkProvider, "grantedScopes").mockResolvedValue(new Set([scope]));
    onTestFinished(() => { enabled.mockRestore(); setLarkCliForTests(null); });
    await createUser(app, { name: "小宁", id: userId });
    const thread = await createThread(app, { spaceId, channel: "lark", userId });
    const another = await createThread(app, { spaceId, channel: "lark", userId });
    const other = await createThread(app, { spaceId, channel: "lark", userId });
    const r = await createRun(app, { kind: "agent", spaceId, title: "读评论", input: { conversationId: thread.id }, userId });
    const grant = (scopes: string[]) => storeConnection(app, { userId, provider: "lark", accountId: "on_ning", accountName: "小宁", scopes, accessToken: "at_ning", refreshToken: "rt_ok", expiresIn: 7200 });
    // Granted before comment reading joined the docs feature.
    await grant(scopesFor("lark", ["docs"]).filter((s) => s !== scope));
    setLarkCliForTests(async (args) => {
      if (args.includes("--help")) return "Risk: read";
      throw new LarkScopeError(["drive:drive"], "缺少权限");
    });
    const read = () => callTool({ app, runId: r.id, spaceId, spaces: null, tools: null, actor: "agent", userId, larkChats: [] }, "lark_read",
      { command: ["drive", "+list-comments", "--url", "https://tenant.larkoffice.com/wiki/example"] });
    const link = "http://omem.test/#/login?provider=lark&scopes=docs%3Adocument.comment%3Aread";
    expect((await read()).text).toContain(`授权链接：${link}。`);
    const login = new URL((await remote(`/api/auth/lark/start?scopes=${encodeURIComponent(scope)}`)).headers.get("location")!);
    expect(login.searchParams.get("scope")?.split(" ").sort()).toEqual(["contact:user.email:readonly", scope, "offline_access"]);
    const refused = new URL((await remote("/api/auth/lark/start?scopes=drive%3Adrive")).headers.get("location")!);
    expect(decodeURIComponent(refused.hash)).toContain("当前飞书应用未开通 drive:drive");
    const key = `connect_wait:${userId}`;
    const pending = async () => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? "[]");
    await run(app.db, "update kv set value = ? where key = ?", JSON.stringify([...await pending(), {
      conversationId: another.id, features: [], scopes: [scope], reason: "读取评论", at: new Date().toISOString(),
    }, {
      conversationId: other.id, features: [], scopes: ["drive:drive"], reason: "查看文件", at: new Date().toISOString(),
    }]), key);
    await grant([scope]);
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toMatchObject([{ conversationId: other.id }]);
    await expect.poll(() => seqMap([thread.id, another.id], async (id) => !!await one(app.db, "select 1 from messages where conversation_id = ? and text like '[授权]%'", id))).toEqual([true, true]);
    expect((await read()).text).toContain(`当前连接已授权 ${scope}，请检查飞书里的资源访问权限`);
    expect(await all(app.db, "select link from notifications where user_id = ?", userId)).toEqual([{ link }]);
  });

  it("leaves out a feature's extra scopes the Feishu app lacks, and refuses only when what it needs is missing", async () => {
    // The Doubao scopes an app may have, without models, projects and the session list.
    const appHas = ["contact:user.email:readonly", "doubao:file:write", "doubao:session.artifact:read", "doubao:session.event:read", "doubao:session.event:write",
      "doubao:session.message.stream:read", "doubao:session.message:read", "doubao:session:read", "doubao:session:write"];
    const enabled = vi.spyOn(larkProvider, "grantedScopes").mockResolvedValue(new Set(appHas));
    onTestFinished(() => enabled.mockRestore());
    const login = new URL((await remote("/api/auth/lark/start?features=doubao")).headers.get("location")!);
    expect(login.searchParams.get("scope")!.split(" ").sort()).toEqual([...appHas, "offline_access"].sort());
    expect(grantedFeatures("lark", appHas)).toContain("doubao");
    enabled.mockResolvedValue(new Set(appHas.filter((s) => s !== "doubao:session:write")));
    const refused = decodeURIComponent(new URL((await remote("/api/auth/lark/start?features=doubao")).headers.get("location")!).hash);
    expect(refused).toContain("“豆包云端 AI”要用的权限（doubao:session:write）");
    expect(refused).toContain("也可以先不勾它登录");
    // The login page (asking for it) and the account page mark the feature as not available, with what is missing.
    const lark = (await (await remote("/api/auth/session?lacking=1")).json()).login.providers.find((p: { id: string }) => p.id === "lark");
    const doubao = lark.features.find((f: { id: string }) => f.id === "doubao");
    expect(doubao.lacking).toEqual(["doubao:session:write"]);
    expect(lark.features.find((f: { id: string }) => f.id === "calendar").lacking).toEqual(expect.arrayContaining(["calendar:calendar:read"]));
    const plain = (await (await remote("/api/auth/session")).json()).login.providers.find((p: { id: string }) => p.id === "lark");
    expect(plain.features.some((f: { lacking?: string[] }) => f.lacking)).toBe(false);
    const start = await remote("/api/auth/lark/start");
    const cb = await remote(`/api/auth/lark/callback?code=c&state=${new URL(start.headers.get("location")!).searchParams.get("state")}`);
    const cookie = /omem_sid=([^;]+)/.exec(cb.headers.get("set-cookie") ?? "")![1];
    const list = await (await remote("/api/auth/connections", { cookie: `omem_sid=${cookie}` })).json();
    const available = list.available.find((p: { id: string }) => p.id === "lark");
    expect(available.features.find((f: { id: string }) => f.id === "doubao").lacking).toEqual(["doubao:session:write"]);
  });

  it("does not offer scopes the Feishu app has not enabled or bundles containing them", async () => {
    const enabled = vi.spyOn(larkProvider, "grantedScopes").mockResolvedValue(new Set(["sheets:spreadsheet:read"]));
    onTestFinished(() => enabled.mockRestore());
    const userId = "scope-check";
    await createUser(app, { name: "小齐", id: userId });
    const denied = (scopes: string[]) => asLarkUser(app, userId, () => asOwner(app, "读取表格", async () => {
      throw new LarkScopeError(scopes, "缺少权限");
    }, { feature: "sheets" }));
    await expect(denied(["sheets:spreadsheet"])).rejects.toThrow(/应用没有开通/);
    expect(await one(app.db, "select link from notifications where user_id = ?", userId)).toBeUndefined();
    await expect(denied(["sheets:spreadsheet", "sheets:spreadsheet:read"])).rejects.toThrow(/scopes=sheets%3Aspreadsheet%3Aread/);
    expect(await one(app.db, "select link from notifications where user_id = ?", userId)).toEqual({ link: "http://omem.test/#/login?provider=lark&scopes=sheets%3Aspreadsheet%3Aread" });
  });

  it("does not fall back to broad scopes for other read commands even when the app has enabled them", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const userId = "safe-scope-reader", spaceId = "personal-safe-scope-reader";
    const enabled = vi.spyOn(larkProvider, "grantedScopes").mockResolvedValue(new Set(["drive:drive", "drive:drive:readonly", "drive:drive.metadata:readonly"]));
    onTestFinished(() => { enabled.mockRestore(); setLarkCliForTests(null); });
    await createUser(app, { name: "小唐", id: userId });
    await storeConnection(app, { userId, provider: "lark", accountId: "on_tang", accountName: "小唐", scopes: ["offline_access"], accessToken: "at_tang", expiresIn: 7200 });
    let missing = ["drive:drive", "drive:drive:readonly", "drive:drive.metadata:readonly"];
    setLarkCliForTests(async (args) => {
      if (args.includes("--help")) return "Risk: read";
      throw new LarkScopeError(missing, "缺少权限");
    });
    const read = () => callTool({ app, runId: null, spaceId, spaces: null, tools: null, actor: "agent", userId, larkChats: [] }, "lark_read",
      { command: ["drive", "+inspect", "--token", "example"] });
    expect((await read()).text).toContain("授权链接：http://omem.test/#/login?provider=lark&scopes=drive%3Adrive.metadata%3Areadonly");
    enabled.mockResolvedValue(new Set(["drive:drive", "drive:drive:readonly"]));
    const unavailable = await read();
    expect(unavailable.text).toContain("当前飞书应用没有开通");
    expect(unavailable.text).not.toContain("授权链接");
    missing = ["drive:drive"];
    const broad = await read();
    expect(broad.text).toContain("不会为这次读取申请读写权限");
    expect(broad.text).not.toContain("授权链接");
    expect(await all(app.db, "select link from notifications where user_id = ?", userId)).toHaveLength(1);
  });

  it("requests one combined card before copying a Wiki doc and resumes conversations waiting for copy access", async () => {
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const userId = "wiki-copier", spaceId = "personal-wiki-copier";
    await createUser(app, { name: "小李", id: userId });
    const thread = await createThread(app, { spaceId, channel: "lark", userId });
    const another = await createThread(app, { spaceId, channel: "lark", userId });
    const r = await createRun(app, { kind: "agent", spaceId, title: "复制周报", input: { conversationId: thread.id }, userId });
    const grant = (scopes: string[]) => storeConnection(app, { userId, provider: "lark", accountId: "on_li", accountName: "小李", scopes, accessToken: "at_li", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    await grant(["offline_access", "docx:document:write_only"]);
    const doc = "https://tenant.larkoffice.com/wiki/Test";
    const ctx = { app, runId: r.id, spaceId, spaces: null, tools: null, actor: "agent" as const, userId, larkChats: [] };
    const commands: string[][] = [];
    setLarkCliForTests(async (args) => { commands.push(args); throw new LarkScopeError(["docx:document"], "缺少权限"); });
    onTestFinished(() => setLarkCliForTests(null));
    const copy = () => callTool(ctx, "lark_doc_copy", { doc, target: "my_library", summary: "复制周报" });
    const link = "http://omem.test/#/login?provider=lark&features=doc-write";
    expect((await copy()).text).toContain(link);
    expect(commands).toEqual([]);
    expect((await callTool(ctx, "lark_doc_fetch", { doc })).text).toContain(link);
    expect((await copy()).text).toContain(link);
    expect(await one(app.db, "select count(*) n, min(link) link from notifications where user_id = ?", userId)).toEqual({ n: 1, link });
    const key = `connect_wait:${userId}`;
    const pending = async () => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? "[]");
    await run(app.db, "update kv set value = ? where key = ?", JSON.stringify([...await pending(), {
      conversationId: another.id, features: [], scopes: ["wiki:node:copy"], reason: "复制飞书文档", at: new Date().toISOString(),
    }]), key);
    await grant(scopesFor("lark", ["docs"]));
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toHaveLength(2);
    await grant(scopesFor("lark", ["doc-write"]));
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toEqual([]);
    await expect.poll(() => seqMap([thread.id, another.id], async (id) => !!await one(app.db, "select 1 from messages where conversation_id = ? and text like '[授权]%'", id))).toEqual([true, true]);
    await expect(asLarkUser(app, userId, () => asOwner(app, "复制文档", async () => {
      throw new LarkScopeError(["wiki:wiki", "wiki:node:copy"], "缺少权限");
    }, { feature: "doc-write", alternatives: ["wiki:node:copy", "wiki:wiki"] }))).rejects.toThrow(/当前连接已授权 wiki:node:copy/);
    expect(await one(app.db, "select count(*) n from notifications where user_id = ?", userId)).toEqual({ n: 1 });
  });

  it("captures a member's own chats with their token, and does not read again what they can already see", async () => {
    const { captureForMember } = await import("../../../../src/adapters/channels/lark/lark-member-capture.ts");
    const { persistChatMessages, sourceMessages } = await import("../../../../src/adapters/channels/lark/messages/lark-messages.ts");
    await createSpace(app, { id: "team-chat", name: "团队群" });
    await addMember(app, "team-chat", "ann", "reader");
    const t = Date.now() - 3600_000;
    const msg = (id: string, chat: string, text: string, i: number) => ({ message_id: id, chat_id: chat, msg_type: "text", content: text, create_time: String(t + i * 1000), sender: { id: i % 2 ? "ou_ann" : "ou_owner", name: i % 2 ? "小安" : "本人" } });
    // The owner captured both chats before: the group into a shared space, the private chat into their own.
    await persistChatMessages(app, { chatId: "oc_team", spaceId: "team-chat", name: "团队", messages: [msg("om_t1", "oc_team", "周会改到周三", 0)] });
    const ownerCopy = await persistChatMessages(app, { chatId: "oc_dm", spaceId: "personal", name: "和小安", messages: [msg("om_d1", "oc_dm", "你好", 0)] });
    const ownerText = (await one<{ text: string }>(app.db, "select text from sources where id = ?", ownerCopy.id!))!.text;
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "messages-p2p"]), accessToken: "at_ann3", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const calls: { args: string[]; as?: string }[] = [];
    // Granted, but capture not turned on: nothing is read.
    setLarkCliForTests(async (args, _cwd, as) => (calls.push({ args, as }), { ok: true, data: { chats: [] } }));
    expect(await captureForMember(app, "ann")).toBe(0);
    expect(calls.some((c) => c.args.includes("+chat-list"))).toBe(false);
    const { setChatCapture } = await import("../../../../src/kernel/identity/connections/connections.ts");
    await setChatCapture(app, "ann", { group: true, p2p: true });
    setLarkCliForTests(async (args, _cwd, as) => {
      calls.push({ args, as });
      if (args.includes("+chat-list")) return { ok: true, data: { chats: [{ chat_id: "oc_team", name: "团队", chat_mode: "group" }, { chat_id: "oc_dm", name: "和本人", chat_mode: "p2p" }] } };
      const chat = args[args.indexOf("--chat-id") + 1];
      return { ok: true, data: { has_more: false, messages: chat === "oc_dm" ? [msg("om_d1", "oc_dm", "你好", 0), msg("om_d2", "oc_dm", "在吗", 1)] : [msg("om_t2", "oc_team", "收到", 1)] } };
    });
    expect(await captureForMember(app, "ann")).toBe(2);
    expect(calls.every((c) => c.as === "ann")).toBe(true);
    // The group: not read (a copy is in a space ann reads); ann is recorded as seeing it.
    expect(calls.some((c) => c.args.includes("oc_team") && c.args.includes("+chat-messages-list"))).toBe(false);
    expect(await one(app.db, "select 1 from source_viewers v join sources s on s.id = v.source_id where s.space_id = 'team-chat' and v.user_id = 'ann'")).toBeTruthy();
    // The private chat: ann's own copy in her space; the owner's copy is untouched.
    const annCopy = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_dm' and space_id = 'personal-ann'"))!;
    expect((await sourceMessages(app, annCopy.id)).messages.map((m: { id: string }) => m.id)).toEqual(["om_d1", "om_d2"]);
    expect((await one<{ text: string }>(app.db, "select text from sources where id = ?", ownerCopy.id!))!.text).toBe(ownerText);
    expect((await sourceMessages(app, ownerCopy.id!)).messages.map((m: { id: string }) => m.id)).toEqual(["om_d1"]);
    expect((await one<{ origin_key: string }>(app.db, "select origin_key from sources where id = ?", annCopy.id))!.origin_key).toBe("lark:chat:oc_dm");
  });

  it("reads someone's calendar and minutes into their space, not what a shared space they read holds", async () => {
    const { captureForMember } = await import("../../../../src/adapters/channels/lark/lark-member-capture.ts");
    await createSpace(app, { id: "weekly", name: "周会" });
    await addMember(app, "weekly", "ann", "reader");
    const at = new Date().toISOString();
    // The owner's capture already put this meeting's minutes in a space ann reads.
    await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,origin_key) values('s_min','weekly','meeting','lark:minutes:obc_weekly','妙记：周会','h','',?,?,'lark:minutes:obc_weekly')", at, at);
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "calendar", "minutes"]), accessToken: "at_ann4", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    const calls: { args: string[]; as?: string }[] = [];
    setLarkCliForTests(async (args, _cwd, as) => {
      calls.push({ args, as });
      if (args.includes("+chat-list")) return { ok: true, data: { chats: [] } };
      if (args.includes("+agenda")) return { ok: true, data: { events: [{ event_id: "evt_a", summary: "和小王一对一", start_time: { date_time: at }, end_time: { date_time: at } }] } };
      if (args.includes("+search")) return { ok: true, data: { items: [{ minute_token: "obc_weekly", title: "周会" }, { minute_token: "obc_talk", title: "用户访谈" }] } };
      if (args.includes("+detail")) return { ok: true, data: { minutes: [{ title: "用户访谈", artifacts: { summary: "谈了退款流程" } }] } };
      return { ok: true, data: {} };
    });
    await captureForMember(app, "ann");
    expect(calls.every((c) => c.as === "ann")).toBe(true);
    expect(await one(app.db, "select 1 from sources where uri = 'lark:calendar:evt_a' and space_id = 'personal-ann'")).toBeTruthy();
    expect((await one<{ text: string }>(app.db, "select text from sources where uri = 'lark:minutes:obc_talk' and space_id = 'personal-ann'"))!.text).toContain("谈了退款流程");
    // The weekly minutes: not read again, ann recorded as seeing the shared copy.
    expect(calls.filter((c) => c.args.includes("+detail")).map((c) => c.args[c.args.indexOf("--minute-tokens") + 1])).toEqual(["obc_talk"]);
    expect(await one(app.db, "select 1 from source_viewers where source_id = 's_min' and user_id = 'ann'")).toBeTruthy();
    // Their own state: the owner's hourly checks are not used up.
    expect(await one(app.db, "select 1 from kv where key = 'lark_calendar_at:ann'")).toBeTruthy();
    expect(await one(app.db, "select 1 from kv where key = 'lark_calendar_at'")).toBeFalsy();
    expect(await one(app.db, "select 1 from kv where key = 'lark_minutes_seen'")).toBeFalsy();
  });

  it("marks whom a space is read for as “本人”: the member in their own space, the owner in a team space", async () => {
    const { captureForMember } = await import("../../../../src/adapters/channels/lark/lark-member-capture.ts");
    const { setChatCapture } = await import("../../../../src/kernel/identity/connections/connections.ts");
    testLarkConfig(app).ownerOpenId = "ou_owner";
    await createSpace(app, { id: "proj-b", name: "项目 B" });
    await addMember(app, "proj-b", "ann", "editor");
    await run(app.db, "insert into kv(key, value) values('lark_subscriptions', ?) on conflict(key) do update set value = excluded.value", JSON.stringify([{ chatId: "oc_proj", spaceId: "proj-b" }]));
    await run(app.db, "insert or ignore into identities(channel, external_id, user_id, kind, created_at) values('lark', 'ou_ann', 'ann', 'alias', ?)", new Date().toISOString());
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "messages-p2p"]), accessToken: "at_ann5", refreshToken: "rt_ok", expiresIn: 7200, refreshExpiresIn: 604800 });
    await setChatCapture(app, "ann", { group: true, p2p: true });
    const t = Date.now() - 3600_000;
    const msg = (id: string, chat: string, who: "ann" | "owner", i: number) => ({ message_id: id, chat_id: chat, msg_type: "text", content: `第 ${i} 条`, create_time: String(t + i * 1000), sender: { id: `ou_${who}`, name: who === "ann" ? "小安" : "老板" } });
    setLarkCliForTests(async (args) => {
      if (args.includes("+chat-list")) return { ok: true, data: { chats: [{ chat_id: "oc_proj", name: "项目 B 群", chat_mode: "group" }, { chat_id: "oc_own", name: "小安的群", chat_mode: "group" }] } };
      const chat = args[args.indexOf("--chat-id") + 1];
      return { ok: true, data: { has_more: false, messages: [msg(`${chat}_1`, chat, "ann", 0), msg(`${chat}_2`, chat, "owner", 1)] } };
    });
    await captureForMember(app, "ann");
    const text = async (space: string, uri: string) => (await one<{ text: string }>(app.db, "select text from sources where space_id = ? and uri = ?", space, uri))!.text;
    // The team space is read for the owner: ann's own line is not “本人” there.
    expect(await text("proj-b", "lark:oc_proj")).toContain("小安:");
    expect(await text("proj-b", "lark:oc_proj")).toContain("老板（本人）:");
    expect(await text("personal-ann", "lark:oc_own")).toContain("小安（本人）:");
    expect(await text("personal-ann", "lark:oc_own")).not.toContain("老板（本人）");
    // One row serves every copy: there only the owner's own words are the owner's, in either space.
    expect(await all(app.db, "select message_id id, sender_kind kind from lark_messages where chat_id in ('oc_proj','oc_own') order by message_id")).toEqual([
      { id: "oc_own_1", kind: "user" }, { id: "oc_own_2", kind: "owner" }, { id: "oc_proj_1", kind: "user" }, { id: "oc_proj_2", kind: "owner" },
    ]);
  });

  it("captures someone's chat into a space they may capture into, else their own", async () => {
    await createSpace(app, { id: "proj", name: "项目" });
    // The owner captured this private chat first, into the owner's personal space.
    await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values('s_p2p','personal','chat','lark:oc_shared','私聊','h','',?,?)", new Date().toISOString(), new Date().toISOString());
    expect(await captureSpace(app, "lark", "oc_shared", "owner")).toBe("personal");
    expect(await captureSpace(app, "lark", "oc_shared", "ann")).toBe("personal-ann");
    await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values('s_grp','proj','chat','lark:oc_group','群','h','',?,?)", new Date().toISOString(), new Date().toISOString());
    expect(await captureSpace(app, "lark", "oc_group", "ann")).toBe("personal-ann");
    await addMember(app, "proj", "ann", "editor");
    expect(await captureSpace(app, "lark", "oc_group", "ann")).toBe("proj");
  });

  it("lets a colleague who is not a user grant their own Feishu from a link only they can complete", async () => {
    const { grantLink, guestUserId } = await import("../../../../src/adapters/channels/lark/identity/grants.ts");
    // The fake Feishu says the authorizing person is ou_ann: a link made for someone else is refused.
    const other = new URL(await grantLink(app, { openId: "ou_someone", name: "小周" }));
    expect(other.origin).toBe("http://omem.test");
    const go = await remote(other.pathname);
    const to = new URL(go.headers.get("location")!);
    expect(to.searchParams.get("scope")).toContain("offline_access");
    const refused = await remote(`/api/auth/lark/callback?code=c&state=${to.searchParams.get("state")}`);
    expect(decodeURIComponent(refused.headers.get("location") ?? "")).toContain("发给别人");
    expect(await findConnection(app, guestUserId("ou_someone"), "lark")).toBeNull();
    // Theirs: kept like a member's connection, under their Feishu id.
    const mine = await remote(new URL(await grantLink(app, { openId: "ou_ann", name: "小安" })).pathname);
    const state = new URL(mine.headers.get("location")!).searchParams.get("state")!;
    const done = await remote(`/api/auth/lark/callback?code=c&state=${state}`);
    expect(await done.text()).toContain("已授权");
    expect(await findConnection(app, guestUserId("ou_ann"), "lark")).toMatchObject({ status: "active" });
    // An unknown or expired link says so.
    expect(await (await remote("/api/auth/lark/grant/nope")).text()).toContain("链接已失效");
  });
});
