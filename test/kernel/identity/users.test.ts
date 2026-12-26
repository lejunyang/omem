import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { getRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createApiToken, createUser, findUser, identitiesOf, identityOwner, linkIdentity, OWNER, resolveIdentity } from "../../../src/core/users.ts";
import { listItems } from "../../../src/context/items/store.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { registeredExtensions } from "../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../src/kernel/modules/switch.ts";
import { botSender, type LarkBot } from "../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, testApp, testLarkConfig } from "../../helpers.ts";

describe("users: identities, spaces, per-user turns and API", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-users-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      lark: { ownerOpenId: "ou_owner" },
      agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
      sessions: { mergeMs: 0 },
    }),
  );
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await releaseAll();
    await server.close();
  });

  it("maps channel identities to users and limits spaces", async () => {
    await createSpace(app, { id: "team", name: "团队" });
    await createSpace(app, { id: "secret", name: "私密" });
    const u = await createUser(app, { name: "小王", id: "wang" });
    await linkIdentity(app, u.id, "lark", "ou_wang");
    await addMember(app, "team", u.id, "reader");
    expect(await resolveIdentity(app, "lark", "ou_owner")).toBe("owner");
    expect(await resolveIdentity(app, "lark", "ou_wang")).toBe("wang");
    expect(await resolveIdentity(app, "lark", "ou_stranger")).toBeNull();
    expect(await accessibleSpaces(app, "owner")).toBeNull();
    expect((await accessibleSpaces(app, "wang"))?.sort()).toEqual(["personal-wang", "team"]);

    // The member's private chat lands in their own space and runs as them.
    const r = await receive(app, { channel: "lark", chatId: "oc_wang", text: "你好", userId: "wang" });
    expect(r.thread.spaceId).toBe("personal-wang");
    expect(r.thread.userId).toBe("wang");
    const done = await waitForRun(app, r.runId!);
    expect(done.error).toBeNull();
    expect((await receive(app, { channel: "lark", chatId: "oc_wang", text: "/space secret", userId: "wang" })).reply).toMatch(/不能访问/);
    expect((await receive(app, { channel: "lark", chatId: "oc_wang", text: "/whoami", userId: "wang" })).reply).toMatch(/personal-wang/);
    expect((await receive(app, { channel: "lark", chatId: "oc_wang", text: "/todo 交周报", userId: "wang" })).reply).toMatch(/已加待办/);
    expect((await listItems(app, { userId: "wang" })).map((i) => i.title)).toContain("交周报");
    expect((await listItems(app, { userId: "owner" })).map((i) => i.title)).not.toContain("交周报");
    expect((await getRun(app, r.runId!)).status).toBe("done");
  }, 60000);

  it("tool tokens carry the user's scope", async () => {
    await importText(app, "secret", { title: "s", text: "机密预算 999" });
    const token = issueToolToken({ runId: null, spaceId: "personal-wang", spaces: await accessibleSpaces(app, "wang"), tools: null, actor: "agent", userId: "wang" });
    const ctx = (await toolContextForToken(app, token))!;
    expect((await callTool(ctx, "search", { query: "机密预算", space: "secret" })).text).toMatch(/不能访问|没有命中/);
    await callTool(ctx, "remember", { content: "回答用英文", kind: "preference" });
    const pref = (await one<{ user_id: string }>(app.db, "select user_id from memories where content = ?", "回答用英文"))!;
    expect(pref.user_id).toBe("wang");
  });

  it("member API tokens reach only the member routes", async () => {
    const base = app.baseUrl!;
    const token = await createApiToken(app, "wang", "test");
    const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect((await fetch(`${base}/api/me`, { headers: h }).then((r) => r.json())).id).toBe("wang");
    // Spaces: only the ones they can read, and only to read.
    expect(((await fetch(`${base}/api/spaces`, { headers: h }).then((r) => r.json())) as { id: string }[]).map((s) => s.id).sort()).toEqual(["personal-wang", "team"]);
    // Members may make spaces of their own (src/kernel/identity/permissions.ts), and manage them.
    expect((await fetch(`${base}/api/spaces`, { method: "POST", headers: h, body: JSON.stringify({ id: "wang-notes", name: "x" }) })).status).toBe(200);
    expect(await accessibleSpaces(app, "wang")).toContain("wang-notes");
    // Runs: only their own (and those they may read).
    expect(((await fetch(`${base}/api/runs`, { headers: h }).then((r) => r.json())) as { runs: { userId?: string }[] }).runs.every((r) => !r.userId || r.userId === "wang")).toBe(true);
    // Settings: a member reads only the lending policy that applies to their credentials (docs/v2/kernel/credentials.md).
    const settings = await fetch(`${base}/api/settings`, { headers: h });
    expect(settings.status).toBe(200);
    const config = ((await settings.json()) as { config: Record<string, unknown> }).config;
    expect(Object.keys(config).sort()).toEqual(["agents", "credentials"]);
    expect(Object.keys(config.agents as object)).toEqual(["accountsDefault"]);
    const asked = await fetch(`${base}/api/ask`, { method: "POST", headers: h, body: JSON.stringify({ text: "/whoami" }) }).then((r) => r.json());
    expect(asked.reply).toMatch(/小王/);
    expect((await fetch(`${base}/api/ask`, { method: "POST", headers: h, body: JSON.stringify({ text: "hi", space: "secret" }) })).status).toBe(403);
    const convs = (await fetch(`${base}/api/conversations`, { headers: h }).then((r) => r.json())) as { user_id: string }[];
    expect(convs.every((c) => c.user_id === "wang")).toBe(true);
  });
});

describe("users: the owner's id in a channel's settings is recorded as an identity when first seen", () => {
  const opened: App[] = [];
  const larkHandler = () => registeredExtensions("configuredChannelIdentity").find((r) => r.module === "lark")!.handler;
  const audits = (app: App) => all<{ actor: string; target: string; detail: string }>(app.db, "select actor, target, detail from audit_events where action = 'lark.identity.configured'");
  const row = (app: App, externalId: string) =>
    one<{ user_id: string; kind: string; app_id: string | null; created_at: string; verified_at: string | null }>(app.db, "select * from identities where channel = 'lark' and external_id = ?", externalId);
  const setup = async (off: boolean) => {
    const app = await testApp();
    opened.push(app);
    testLarkConfig(app).ownerOpenId = "ou_boss";
    testLarkConfig(app).appId = "cli_main";
    // App.open synced the switch from its own settings; turn the module off after it.
    setDisabledModules(off ? ["lark"] : []);
    return app;
  };
  afterEach(() => {
    setDisabledModules([]);
    vi.restoreAllMocks();
    for (const app of opened.splice(0)) app.db.close();
  });

  for (const off of [false, true]) {
    it(`飞书模块${off ? "关着" : "开着"}：第一次解析主人的 ownerOpenId 先写入主人的身份行，再认成主人`, async () => {
      const app = await setup(off);
      const resolve = vi.spyOn(larkHandler(), "resolve");
      expect(await row(app, "ou_boss")).toBeUndefined();
      expect(await resolveIdentity(app, "lark", "ou_boss")).toBe("owner");
      // The handler gets the owner's account as the core found it active.
      const owner = (await findUser(app, OWNER))!;
      expect(owner.disabledAt).toBeNull();
      expect(resolve).toHaveBeenCalledWith(app, "ou_boss", owner.id);
      expect(await row(app, "ou_boss")).toMatchObject({ user_id: owner.id, kind: "alias", app_id: "cli_main" });
      expect((await row(app, "ou_boss"))!.verified_at).toBeTruthy();
      expect((await audits(app)).map(r => ({ ...r, detail: JSON.parse(r.detail) })))
        .toEqual([{ actor: "system", target: owner.id, detail: { externalId: "ou_boss", appId: "cli_main" } }]);
      // Nobody else: another id, and the same id in another channel.
      expect(await resolveIdentity(app, "lark", "ou_stranger")).toBeNull();
      expect(await resolveIdentity(app, "telegram", "ou_boss")).toBeNull();
      expect((await identitiesOf(app, owner.id)).map((i) => i.external_id)).toEqual(["ou_boss"]);
    });
  }

  it("重复解析不再写；删掉配置后历史身份还在，照样认成主人", async () => {
    const app = await setup(false);
    expect(await resolveIdentity(app, "lark", "ou_boss")).toBe("owner");
    const first = (await row(app, "ou_boss"))!;
    for (let i = 0; i < 3; i++) expect(await resolveIdentity(app, "lark", "ou_boss")).toBe("owner");
    expect(await row(app, "ou_boss")).toEqual(first);
    expect(await audits(app)).toHaveLength(1);
    testLarkConfig(app).ownerOpenId = undefined;
    expect(await resolveIdentity(app, "lark", "ou_boss")).toBe("owner");
    expect(await row(app, "ou_boss")).toEqual(first);
    expect(await audits(app)).toHaveLength(1);
  });

  it("主人停用时配置的 id 解析为 null、不抛错、不写身份；别人占着同一个 id 也不归他", async () => {
    const app = await setup(false);
    await run(app.db, "update users set disabled_at = ? where id = ?", new Date().toISOString(), "owner");
    const resolve = vi.spyOn(larkHandler(), "resolve");
    await expect((() => resolveIdentity(app, "lark", "ou_boss"))()).resolves.not.toThrow();
    expect(await resolveIdentity(app, "lark", "ou_boss")).toBeNull();
    expect(resolve).toHaveBeenCalled();
    expect(await row(app, "ou_boss")).toBeUndefined();
    expect(await audits(app)).toEqual([]);
    const wang = await createUser(app, { name: "小王", id: "wang" });
    await linkIdentity(app, wang.id, "lark", "ou_boss", { kind: "alias" });
    expect(await resolveIdentity(app, "lark", "ou_boss")).toBeNull();
    // Active again: the settings still say whose id it is; the row someone else holds is left as it is.
    await run(app.db, "update users set disabled_at = null where id = ?", "owner");
    expect(await resolveIdentity(app, "lark", "ou_boss")).toBe("owner");
    expect(await identityOwner(app, "lark", "ou_boss")).toBe(wang.id);
    expect(await audits(app)).toEqual([]);
  });

  it("额外机器人：botSender 直接返回配置的用户，不问补录处理者、不写身份；它的 ownerOpenId 也不因此认成谁", async () => {
    const app = await setup(false);
    const wang = await createUser(app, { name: "小王", id: "wang" });
    const mine = { id: "helper", appId: "cli_helper", agent: "assistant", enabled: true, ownerOpenId: "ou_boss_in_helper" } as LarkBot;
    const theirs = { id: "wang-bot", appId: "cli_wangbot", agent: "assistant", enabled: true, ownerOpenId: "ou_wang_in_bot", userId: wang.id } as LarkBot;
    testLarkConfig(app).bots = [mine, theirs];
    const resolve = vi.spyOn(larkHandler(), "resolve");
    expect(await botSender(app, mine, { open_id: "ou_boss_in_helper" })).toBe("owner");
    expect(await botSender(app, theirs, { open_id: "ou_wang_in_bot" })).toBe(wang.id);
    expect(resolve).not.toHaveBeenCalled();
    expect(await all(app.db, "select 1 from identities")).toEqual([]);
    expect(await resolveIdentity(app, "lark", "ou_boss_in_helper")).toBeNull();
    expect(await resolveIdentity(app, "lark", "ou_wang_in_bot")).toBeNull();
    expect(await all(app.db, "select 1 from identities")).toEqual([]);
  });
});
