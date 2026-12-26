import { afterAll, afterEach, describe, expect, it } from "vitest";
import { one, run } from "../../../../../src/core/db.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { registerLoginProvider, setAuthFetchForTests } from "../../../../../src/kernel/identity/connections/providers.ts";
import { findConnection } from "../../../../../src/kernel/identity/vault.ts";
import { grantLink, guestUserId, hasGrant } from "../../../../../src/adapters/channels/lark/identity/grants.ts";
import { testApp, testHome, testLarkConfig } from "../../../../helpers.ts";

/**
 * The Feishu web app login and a colleague's grant link after the kernel took them over by `:provider`
 * (docs/v2/restructure/channels.md, B15): the old addresses work as they did, the connection is kept under
 * `lark:<open_id>`, and with the module off neither address is anything.
 */
const people: Record<string, { open_id: string; union_id: string; name: string }> = {
  c_owner: { open_id: "ou_owner", union_id: "on_owner", name: "本人" },
  c_wang: { open_id: "ou_wang", union_id: "on_wang", name: "小王" },
  c_zhou: { open_id: "ou_zhou", union_id: "on_zhou", name: "小周" },
};
setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  if (u.endsWith("/open-apis/authen/v2/oauth/token")) {
    const b = JSON.parse(String(init?.body));
    if (b.client_secret !== "test-secret" || !people[b.code]) return new Response(JSON.stringify({ code: 20003, error: "invalid_grant", error_description: "bad code" }), { status: 400 });
    return new Response(JSON.stringify({ code: 0, access_token: `at_${b.code}`, refresh_token: `rt_${b.code}`, expires_in: 7200, refresh_token_expires_in: 604800 }));
  }
  if (u.endsWith("/open-apis/authen/v1/user_info")) {
    const code = String((init?.headers as Record<string, string>).authorization).replace("Bearer at_", "");
    return new Response(JSON.stringify({ code: 0, data: { ...people[code], tenant_key: "t1" } }));
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch);
afterAll(() => setAuthFetchForTests(null));
afterEach(() => syncModules({ modules: { disabled: [] } }));

process.env.OMEM_TEST_LARK_SECRET_G = "test-secret";
const config = (extra: Record<string, unknown> = {}) => ({
  webUrl: "https://omem.example.test",
  lark: { appId: "cli_test", appSecretEnv: "OMEM_TEST_LARK_SECRET_G", ownerOpenId: "ou_owner", webApp: true },
  auth: { enabled: true, providers: ["lark"], signup: { lark: "open" } },
  ...extra,
});
const REMOTE = { remoteAddress: "192.0.2.7" };

async function serve(extra: Record<string, unknown> = {}) {
  const app = await testApp(await testHome(config(extra)));
  const { startServer } = await import("../../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  return { app, server, close: async () => { await server.close(); app.db.close(); } };
}

describe("with the Feishu module on", () => {
  it("opens a link already sent (old address), only its person completes it, kept under lark:<open_id>", async () => {
    const { app, server, close } = await serve();
    try {
      // A link sent before this change: the ticket is the same kv row it always was.
      await run(app.db, "insert into kv(key,value) values(?,?)", "lark_grant:sentBefore", JSON.stringify({ openId: "ou_zhou", name: "小周", at: Date.now() - 10 * 60_000 }));
      const open = async (path: string) => {
        const r = await server.inject({ ...REMOTE, url: path });
        expect(r.statusCode).toBe(302);
        return new URL(r.headers.location as string);
      };
      // Someone else completing it is refused, and nothing is kept for either of them.
      const first = await open("/api/auth/lark/grant/sentBefore");
      expect(first.origin).toBe("https://accounts.feishu.cn");
      expect(first.searchParams.get("scope")!.split(" ").sort()).toEqual(["docs:permission.member:create", "offline_access"]);
      const refused = await server.inject({ ...REMOTE, url: `/api/auth/lark/callback?code=c_wang&state=${first.searchParams.get("state")}` });
      expect(decodeURIComponent(String(refused.headers.location))).toContain("发给别人");
      expect(await findConnection(app, guestUserId("ou_zhou"), "lark")).toBeNull();
      expect(await findConnection(app, "lark:ou_wang", "lark")).toBeNull();
      // Its own person: kept under their Feishu id, able to add the bot.
      const second = await open("/api/auth/lark/grant/sentBefore");
      const done = await server.inject({ ...REMOTE, url: `/api/auth/lark/callback?code=c_zhou&state=${second.searchParams.get("state")}` });
      expect(done.statusCode).toBe(200);
      expect(done.body).toContain("已授权");
      expect(await findConnection(app, "lark:ou_zhou", "lark")).toMatchObject({ status: "active" });
      expect(await hasGrant(app, "ou_zhou")).toBe(true);
      // A new link has the same address, and half an hour later it is gone.
      const link = new URL(await grantLink(app, { openId: "ou_wang", name: "小王" }));
      expect(link.pathname).toMatch(/^\/api\/auth\/lark\/grant\/[A-Za-z0-9_-]+$/);
      expect((await server.inject({ ...REMOTE, url: link.pathname })).statusCode).toBe(302);
      await run(app.db, "insert into kv(key,value) values(?,?)", "lark_grant:old", JSON.stringify({ openId: "ou_wang", name: "小王", at: Date.now() - 31 * 60_000 }));
      for (const t of ["old", "unknown"]) expect((await server.inject({ ...REMOTE, url: `/api/auth/lark/grant/${t}` })).body).toContain("链接已失效");
    } finally { await close(); }
  });

  it("signs in from the web app at the old address; the session names the app under appLogin", async () => {
    const { app, server, close } = await serve();
    try {
      const session = await server.inject({ ...REMOTE, url: "/api/auth/session" });
      expect(session.json().appLogin).toEqual({ lark: "cli_test" });
      expect(session.json()).not.toHaveProperty("larkApp");
      const r = await server.inject({ ...REMOTE, method: "POST", url: "/api/auth/lark/app", payload: { code: "c_wang" } });
      expect(r.statusCode).toBe(200);
      expect(String(r.headers["set-cookie"])).toMatch(/omem_sid=/);
      const wang = r.json().userId as string;
      expect(await one<{ via: string; restricted: number }>(app.db, "select via, restricted from auth_sessions where user_id = ?", wang)).toEqual({ via: "lark", restricted: 0 });
      // Multi-user login off: only the owner, and the session says it came from the web app.
      app.config.auth.enabled = false;
      expect((await server.inject({ ...REMOTE, method: "POST", url: "/api/auth/lark/app", payload: { code: "c_wang" } })).statusCode).toBe(403);
      const owner = await server.inject({ ...REMOTE, method: "POST", url: "/api/auth/lark/app", payload: { code: "c_owner" } });
      expect(owner.json()).toMatchObject({ ok: true, userId: "owner", restricted: false });
      expect((await one<{ via: string }>(app.db, "select via from auth_sessions where user_id = 'owner' order by created_at desc limit 1"))!.via).toBe("lark-app");
      // The web app turned off: not in the session, and the address refuses.
      testLarkConfig(app).webApp = false;
      expect((await server.inject({ ...REMOTE, url: "/api/auth/session" })).json().appLogin).toEqual({});
      const off = await server.inject({ ...REMOTE, method: "POST", url: "/api/auth/lark/app", payload: { code: "c_owner" } });
      expect(off.statusCode).toBe(403);
      expect(off.json().error).toContain("没有打开飞书网页应用");
    } finally { await close(); }
  });

  it("answers only for a provider that offers the web app login or grant links", async () => {
    // Registered, can log in, but offers neither.
    const undo = registerLoginProvider({ id: "plat", label: "示例平台", channel: "plat", unavailable: () => null });
    const { server, close } = await serve();
    try {
      for (const p of ["plat", "nope"]) {
        const local = [
          await server.inject({ method: "POST", url: `/api/auth/${p}/app`, payload: { code: "c_owner" } }),
          await server.inject({ url: `/api/auth/${p}/grant/abc` }),
        ];
        for (const r of local) {
          expect(r.statusCode, p).toBe(404);
          expect(r.json().error).toContain("没有这个登录方式");
        }
        // Not public: someone not signed in is asked to sign in first.
        expect((await server.inject({ ...REMOTE, method: "POST", url: `/api/auth/${p}/app`, payload: { code: "c_owner" } })).statusCode, p).toBe(401);
        expect((await server.inject({ ...REMOTE, url: `/api/auth/${p}/grant/abc` })).statusCode, p).toBe(401);
      }
      expect((await server.inject({ ...REMOTE, url: "/api/auth/session" })).json().appLogin).toEqual({ lark: "cli_test" });
      // Other routes that happen to end the same way stay behind the login.
      expect((await server.inject({ ...REMOTE, method: "DELETE", url: "/api/auth/connections/app" })).statusCode).toBe(401);
    } finally { undo(); await close(); }
  });

  it("keeps the document capture settings at the same address, each person their own", async () => {
    const { app, server, close } = await serve();
    try {
      const { ROUTE_RULES } = await import("../../../../../src/kernel/identity/routes.ts");
      expect([ROUTE_RULES["GET /api/lark/doc-capture"], ROUTE_RULES["PUT /api/lark/doc-capture"]]).toEqual(["self", "self"]);
      const got = await server.inject({ url: "/api/lark/doc-capture" });
      expect(got.statusCode).toBe(200);
      expect(got.json().capture).toMatchObject({ on: true });
      const put = await server.inject({ method: "PUT", url: "/api/lark/doc-capture", payload: { skipLibrary: true } });
      expect(put.statusCode).toBe(200);
      expect(put.json().capture).toMatchObject({ skipLibrary: true });
      expect(await one<{ actor: string; target: string; detail: string }>(app.db, "select actor, target, detail from audit_events where action = 'connection.doc-capture'")).toEqual({ actor: "owner", target: "owner", detail: JSON.stringify({ skipLibrary: true }) });
      expect((await server.inject({ method: "PUT", url: "/api/lark/doc-capture", payload: { on: "yes" } })).statusCode).toBe(400);
      expect((await server.inject({ ...REMOTE, url: "/api/lark/doc-capture" })).statusCode).toBe(401);
    } finally { await close(); }
  });
});

describe("with the Feishu module off", () => {
  it("neither old address is a login, the session offers no web app, and the capture settings are gone", async () => {
    const { server, close } = await serve({ modules: { disabled: ["lark"] } });
    try {
      const app = await server.inject({ method: "POST", url: "/api/auth/lark/app", payload: { code: "c_owner" } });
      const grant = await server.inject({ url: "/api/auth/lark/grant/sentBefore" });
      for (const r of [app, grant]) {
        expect(r.statusCode).toBe(404);
        expect(r.json().error).toContain("没有这个登录方式");
      }
      expect((await server.inject({ ...REMOTE, method: "POST", url: "/api/auth/lark/app", payload: { code: "c_owner" } })).statusCode).toBe(401);
      expect((await server.inject({ ...REMOTE, url: "/api/auth/session" })).json().appLogin).toEqual({});
      expect((await server.inject({ url: "/api/lark/doc-capture" })).statusCode).toBe(404);
    } finally { await close(); }
  });
});
