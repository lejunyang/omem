import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { testHome } from "../../../helpers.ts";
import { boot } from "../../../../src/main.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { larkProvider } from "../../../../src/adapters/channels/lark/auth/lark.ts";
import { LARK_BOT_ADDONS, larkAppScopes } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { LarkScopeError, setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { setFeatureOff } from "../../../../src/kernel/identity/connections/connections.ts";
import { connectionGranted } from "../../../../src/kernel/identity/connections/connect-wait.ts";
import { grantedFeatures, scopesFor } from "../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";

const read = scopesFor("lark", ["sheets"]), bundle = scopesFor("lark", ["sheets-write"]);
const writes = ["sheets:spreadsheet:create", "sheets:spreadsheet:write_only", "sheets:spreadsheet.meta:write_only",
  "base:app:create", "base:app:update", "base:table:create", "base:table:update", "base:field:create", "base:field:update", "base:record:create", "base:record:update", "base:view:write_only"];
it("registers only the user scopes for authoring, apart from read-only consent", async () => {
  expect(bundle.slice().sort()).toEqual([...read, "drive:drive.metadata:readonly", ...writes].sort());
  for (const s of writes) {
    expect(LARK_BOT_ADDONS.scopes.user).toContain(s);
    expect(LARK_BOT_ADDONS.scopes.tenant).not.toContain(s);
    expect(read).not.toContain(s);
  }
  const scopes = [{ scope: writes[0], token_types: ["tenant"] }, { scope: writes[1], token_types: ["user"] }];
  const mock = (async (url: string) => new Response(JSON.stringify(url.includes("tenant_access_token") ? { code: 0, tenant_access_token: "fixture" } : { code: 0, data: { app: { scopes } } }))) as typeof fetch;
  expect(await larkAppScopes("fixture", "fixture", mock, "user")).toEqual(new Set([writes[1]]));
});

it("offers one opt-in at all four write entry points and resumes only on full consent", async () => {
  vi.stubEnv("OMEM_TEST_SHEETS_SECRET", "fixture");
  const home = await testHome({ webUrl: "http://omem.test", auth: { enabled: true }, lark: { appId: "fixture", appSecretEnv: "OMEM_TEST_SHEETS_SECRET" },
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] } });
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  const enabled = vi.spyOn(larkProvider, "grantedScopes").mockResolvedValue(new Set(bundle));
  try {
    const userId = "writer", spaceId = "personal-writer";
    await createUser(app, { id: userId, name: "小许" });
    await linkIdentity(app, userId, "lark", "ou_fixture");
    const thread = await createThread(app, { spaceId, channel: "lark", userId });
    const r = await createRun(app, { spaceId, userId, kind: "agent", title: "填写表格", input: { conversationId: thread.id } });
    const ctx = { app, runId: r.id, spaceId, userId, spaces: null, tools: null, actor: "agent" as const, larkChats: [] };
    const api = (path: string) => fetch(app.baseUrl + path, { redirect: "manual", headers: { "x-forwarded-for": "203.0.113.9" } });
    const grant = (scopes: string[]) => storeConnection(app, { userId, provider: "lark", accountId: "on_fixture", accountName: "小许", scopes, accessToken: "fixture", expiresIn: 7200 });
    const operations = [
      ["sheets", "+workbook-create", writes[0]], ["sheets", "+table-put", writes[1]],
      ["base", "+base-create", "base:app:create"], ["base", "+record-upsert", "base:record:update"],
    ];
    let missing = "", postConsent = false, denyFile = false, denyMeta = false;
    let writeCalls = 0;
    setLarkCliForTests(async (args, _, as) => {
      if (args.includes("--help")) return args.includes("+cells-get") ? "Risk: read" : "Risk: write";
      expect(as).toBe(userId);
      if (args.includes("batch_query")) {
        if (denyMeta) throw new LarkScopeError(["drive:drive", "drive:drive.metadata:readonly"], "metadata");
        return { data: { metas: [{ owner_id: "ou_fixture" }] } };
      }
      if (args.includes("+cells-get")) return { data: { values: [[1]] } };
      writeCalls++;
      if (denyFile) throw new Error("Forbidden: no edit access to this file");
      if (!postConsent) throw new LarkScopeError([missing], "missing_scope");
      return { data: { updated: true } };
    });
    const write = ([domain, cmd, scope]: string[]) => {
      missing = scope;
      const target = cmd.endsWith("create") ? undefined : `https://tenant.larkoffice.com/${domain}/Demo`;
      return callTool(ctx, "lark_write", { command: [domain, cmd, ...(target ? ["--url", target] : [])], target, summary: "填写排期" });
    };
    const link = "http://omem.test/#/login?provider=lark&features=sheets-write";
    expect((await write(operations[0])).text).toContain(link + "。"); // Not connected.
    await grant(read);
    for (const op of operations) expect((await write(op)).text).toContain(link + "。");
    denyMeta = true;
    expect((await write(operations[1])).text).toContain(link + "。");
    denyMeta = false;
    expect(await all(app.db, "select link from notifications where user_id = ?", userId)).toEqual([{ link }]);
    const oauth = new URL((await api("/api/auth/lark/start?features=sheets-write")).headers.get("location")!);
    expect(oauth.searchParams.get("scope")!.split(" ").sort()).toEqual([...bundle, "contact:user.email:readonly"].sort());
    enabled.mockResolvedValue(new Set(bundle.filter(s => s !== "base:record:update")));
    const blocked = (await write(operations[1])).text;
    expect(blocked).toContain("base:record:update");
    expect(blocked).not.toContain("授权链接");
    const blockedUrl = new URL((await api("/api/auth/lark/start?features=sheets-write")).headers.get("location")!);
    expect(decodeURIComponent(blockedUrl.hash)).toContain("base:record:update");
    enabled.mockResolvedValue(new Set(bundle));
    // The real callback stores the provider's returned grants, not the set that was requested.
    const exchange = vi.spyOn(larkProvider, "exchange").mockResolvedValue({ accessToken: "fixture", refreshToken: "fixture", expiresIn: 7200, scope: writes[0] });
    const identity = vi.spyOn(larkProvider, "whoami").mockResolvedValue({ externalId: "on_fixture", name: "小许", tenant: "example", aliases: [{ externalId: "ou_fixture", appId: "fixture" }] });
    const callback = async (u: URL) => {
      const res = await api(`/api/auth/lark/callback?code=fixture&state=${u.searchParams.get("state")}`);
      expect(decodeURIComponent(res.headers.get("location")!)).not.toContain("error=");
    };
    await callback(oauth);
    await connectionGranted(app, userId, "lark");
    const pending = () => one(app.db, "select 1 from kv where key = ?", `connect_wait:${userId}`);
    expect(grantedFeatures("lark", [...read, writes[0]])).not.toContain("sheets-write");
    expect(await pending()).toBeDefined();
    expect((await write(operations[1])).text).toContain(link + "。"); // Can create, cannot fill cells.
    await setFeatureOff(app, userId, "lark", "sheets-write", true);
    exchange.mockResolvedValue({ accessToken: "fixture", refreshToken: "fixture", expiresIn: 7200, scope: bundle.join(" ") });
    const full = new URL((await api("/api/auth/lark/start?features=sheets-write")).headers.get("location")!);
    await callback(full);
    await connectionGranted(app, userId, "lark"); // Turned off meanwhile: do not resume.
    expect(await pending()).toBeDefined();
    await setFeatureOff(app, userId, "lark", "sheets-write", false);
    exchange.mockRestore(); identity.mockRestore();
    await connectionGranted(app, userId, "lark");
    expect(await pending()).toBeUndefined();
    await expect.poll(() => one(app.db, "select 1 from messages where conversation_id = ? and text like '[授权]%'", thread.id)).toBeDefined();
    postConsent = true;
    expect((await write(operations[1])).text).toContain("已执行");
    denyFile = true;
    const forbidden = (await write(operations[1])).text;
    expect(forbidden).toContain("no edit access");
    expect(forbidden).not.toContain("授权链接");
    denyFile = false;
    postConsent = false;
    expect((await write(operations[1])).text).toContain("检查飞书里的资源访问权限");
    await setFeatureOff(app, userId, "lark", "sheets-write", true);
    const before = writeCalls;
    expect((await write(operations[1])).text).toContain("关掉了「让助手写表格和多维表格」");
    expect(writeCalls).toBe(before);
    expect((await callTool(ctx, "lark_read", { command: ["sheets", "+cells-get"] })).isError).toBe(false);
  } finally {
    await releaseAll(); await server.close(); vi.restoreAllMocks(); setLarkCliForTests(null); vi.unstubAllEnvs();
  }
});
