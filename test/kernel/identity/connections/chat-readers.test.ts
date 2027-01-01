import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgetReaders, readerAccess, readerChats } from "../../../../src/kernel/identity/chat-readers.ts";
import { setChatMemberListerForTests, setDocPublicityForTests, syncChatMembers, syncDocPublic } from "../../../../src/adapters/channels/lark/auth/lark-readers-sync.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { persistChatMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser, linkIdentity, personalSpaceId, updateUser } from "../../../../src/core/users.ts";
import { refExcerpt, refName, validateItemRefs } from "../../../../src/context/items/work/evidence.ts";
import { boot } from "../../../../src/main.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { testApp, readyHome, testLarkConfig } from "../../../helpers.ts";

const HOUR = 3_600_000;
const msg = (id: string, at: number, who: [string, string], t: string) => ({ message_id: id, create_time: String(at), msg_type: "text", content: JSON.stringify({ text: t }), sender: { id: who[0], name: who[1] } });
const OWNER_ID: [string, string] = ["ou_owner", "本人"];
const WANG: [string, string] = ["ou_wang", "小王"];
const LIN: [string, string] = ["ou_lin", "小林"];
const t0 = Date.now() - 200 * 24 * HOUR;

/** A group with talk long before anyone here joined, filed in the owner's space. */
async function seed(app: App) {
  await persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目群", messages: [
    msg("om_1", t0, OWNER_ID, "早先的讨论：预算方案"),
    msg("om_2", t0 + HOUR, LIN, "旧报价发给本人了"),
    msg("om_3", t0 + 2 * HOUR, LIN, "新进展：上线时间定在周五"),
  ] });
  return (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_team'"))!.id;
}

describe("a member reads what they can see in Feishu, though it is filed in the owner's space", () => {
  let app: App;
  let team: string, pair: string, closed: string, open: string, linked: string;
  const mine = personalSpaceId("u2");
  let ctx: ToolContext;
  let members: string[] = ["ou_owner", "ou_wang"];

  beforeAll(async () => {
    app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    await createUser(app, { id: "u2", name: "小王" });
    await createUser(app, { id: "u3", name: "小周" });
    await linkIdentity(app, "u2", "lark", "ou_wang");
    team = await seed(app);
    // 小王 and the owner in private: 小王 is in it.
    await persistChatMessages(app, { chatId: "oc_pair", spaceId: "personal", name: "小王", messages: [msg("om_p1", t0, WANG, "私聊里说的上线时间"), msg("om_p2", t0 + HOUR, OWNER_ID, "好的")] });
    await run(app.db, "insert into lark_cursors(chat_id, chat_mode) values('oc_pair', 'p2p')");
    pair = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_pair'"))!.id;
    const doc = async (token: string, title: string, text: string) => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://tenant.larkoffice.com/docx/${token}`, title, text, meta: { documentId: token } })).id;
    open = await doc("doxOpen", "上线手册", "上线手册\n全公司可读：灰度流程");
    closed = await doc("doxClosed", "薪酬方案", "薪酬方案\n只给少数人");
    linked = await doc("doxLinked", "群里贴的计划", "群里贴的计划\n周五上线");
    await run(app.db, "insert or ignore into lark_doc_links(token, message_id, chat_id) values('doxLinked', 'om_3', 'oc_team')");
    setChatMemberListerForTests(async (chat) => (chat === "oc_team" ? { ids: members, complete: true, via: "cli" } : null));
    setDocPublicityForTests(async (token) => (token === "doxOpen" ? "tenant_readable" : "closed"));
    ctx = { app, runId: null, spaceId: mine, spaces: [mine], tools: null, actor: "agent", userId: "u2" };
  });
  afterAll(() => {
    setChatMemberListerForTests(null);
    setDocPublicityForTests(null);
    // global-setup removes the temporary homes after the database workers have exited.
    app.db.close();
  });

  it("a group they are in, whether or not they ever spoke there, all of its history", async () => {
    expect(await readerAccess(app, "u2", team)).toBeNull();
    await syncChatMembers(app);
    expect((await readerChats(app, "u2")).get("oc_team")).toBeNull();
    const read = await callTool(ctx, "read_source", { source: team });
    expect(read.text).toContain("预算方案");
    expect(read.text).toContain("上线时间定在周五");
    expect((await callTool(ctx, "search", { query: "预算方案" })).text).toContain(team);
    await expect((() => validateItemRefs(app, [`src:${team}#L1`], "u2", [mine], null))()).resolves.not.toThrow();
    // Someone not in the group: nothing.
    expect(await readerAccess(app, "u3", team)).toBeNull();
  });

  it("a private chat they are in, from their own words", async () => {
    expect((await callTool(ctx, "read_source", { source: pair })).text).toContain("私聊里说的上线时间");
  });

  it("leaving the group ends it at the next listing; a listing that failed changes nothing", async () => {
    members = ["ou_owner"];
    await run(app.db, "update lark_chat_member_sync set checked_at = ''");
    await syncChatMembers(app);
    expect(await readerAccess(app, "u2", team)).toBeNull();
    members = ["ou_owner", "ou_wang"];
    await run(app.db, "update lark_chat_member_sync set checked_at = ''");
    await syncChatMembers(app);
    expect((await readerAccess(app, "u2", team))?.kind).toBe("chat");
    setChatMemberListerForTests(async () => null);
    await run(app.db, "update lark_chat_member_sync set checked_at = ''");
    await syncChatMembers(app);
    expect((await readerAccess(app, "u2", team))?.kind).toBe("chat");
    setChatMemberListerForTests(async (chat) => (chat === "oc_team" ? { ids: members, complete: true, via: "cli" } : null));
  });

  it("documents: open to the whole company, or Feishu said they may view it; an answer stays until a newer one", async () => {
    await syncDocPublic(app);
    forgetReaders(app);
    expect(await one(app.db, "select open from lark_doc_public where token = 'doxOpen'")).toEqual({ open: 1 });
    expect(await readerAccess(app, "u2", open)).toEqual({ kind: "doc", allowed: true });
    expect((await callTool(ctx, "search", { query: "灰度流程" })).text).toContain(open);
    // Someone with no Feishu identity here does not get documents open to the company.
    expect(await readerAccess(app, "u3", open)).toBeNull();
    // Not open, never asked: not theirs; linked in their group: shown by title until asked.
    expect(await readerAccess(app, "u2", closed)).toBeNull();
    expect(await readerAccess(app, "u2", linked)).toEqual({ kind: "doc", allowed: "check" });
    // Asked three days ago and allowed: still readable.
    await run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?, 'u2', 1, ?)", closed, new Date(Date.now() - 3 * 24 * HOUR).toISOString());
    forgetReaders(app);
    expect((await callTool(ctx, "read_source", { source: closed })).text).toContain("只给少数人");
  });

  it("not what the owner restricted, nor for a disabled account or a run kept to other spaces", async () => {
    await run(app.db, "update sources set visibility = 'restricted' where id = ?", team);
    forgetReaders(app);
    expect(await readerAccess(app, "u2", team)).toBeNull();
    await run(app.db, "update sources set visibility = 'space' where id = ?", team);
    forgetReaders(app);
    expect((await callTool({ ...ctx, spaces: ["personal-other"] }, "read_source", { source: team })).isError).toBe(true);
    await expect(() => validateItemRefs(app, [`src:${team}`], "u2", [mine])).rejects.toThrow(/无权引用/);
    await updateUser(app, "u2", { disabled: true });
    forgetReaders(app);
    expect(await readerAccess(app, "u2", team)).toBeNull();
    await updateUser(app, "u2", { disabled: false });
    forgetReaders(app);
    expect((await readerAccess(app, "u2", team))?.kind).toBe("chat");
  });
});

describe("where someone's history starts, when their own Feishu says", () => {
  it("nothing is asked as someone disabled; they are taken in at the next check once enabled again", async () => {
    const app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    try {
      await createUser(app, { id: "u2", name: "小王" });
      await linkIdentity(app, "u2", "lark", "ou_wang");
      await storeConnection(app, { userId: "u2", provider: "lark", accountId: "on_wang", accountName: "小王", scopes: [], accessToken: "at_wang", expiresIn: 7200 });
      await seed(app);
      setChatMemberListerForTests(async () => ({ ids: ["ou_owner", "ou_wang"], complete: true, via: "cli" }));
      const asked: (string | undefined)[] = [];
      setLarkCliForTests(async (_args, _cwd, actor) => { asked.push(actor); return { ok: true, data: { messages: [{ message_id: "om_3" }] } }; });
      const listed = () => all(app.db, "select user_id from lark_chat_members where chat_id = 'oc_team'");
      await updateUser(app, "u2", { disabled: true });
      await syncChatMembers(app);
      expect(asked).toEqual([]);
      expect(await listed()).toEqual([]);
      await updateUser(app, "u2", { disabled: false });
      await run(app.db, "update lark_chat_member_sync set checked_at = '2026-01-01T00:00:00.000Z'");
      await syncChatMembers(app);
      expect(asked).toEqual(["u2"]);
      expect(await listed()).toEqual([{ user_id: "u2" }]);
    } finally {
      setChatMemberListerForTests(null);
      setLarkCliForTests(null);
      app.db.close();
    }
  });

  it("a newcomer whose Feishu shows them only later talk reads from there, and searches only that", async () => {
    const app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    try {
      await createUser(app, { id: "u2", name: "小王" });
      await linkIdentity(app, "u2", "lark", "ou_wang");
      await storeConnection(app, { userId: "u2", provider: "lark", accountId: "on_wang", accountName: "小王", scopes: [], accessToken: "at_wang", expiresIn: 7200 });
      const team = await seed(app);
      setChatMemberListerForTests(async () => ({ ids: ["ou_owner", "ou_wang"], complete: true, via: "cli" }));
      // Asked as 小王, Feishu's first visible message is om_3.
      setLarkCliForTests(async (args, _cwd, actor) => {
        if (args.includes("+chat-messages-list") && actor === "u2") return { ok: true, data: { messages: [{ message_id: "om_3" }] } };
        throw new Error(`unexpected ${args.join(" ")}`);
      });
      await syncChatMembers(app);
      expect((await readerChats(app, "u2")).get("oc_team")).toBe(t0 + 2 * HOUR);
      const mine = personalSpaceId("u2");
      const ctx: ToolContext = { app, runId: null, spaceId: mine, spaces: [mine], tools: null, actor: "agent", userId: "u2" };
      const read = (await callTool(ctx, "read_source", { source: team })).text;
      expect(read).toContain("上线时间定在周五");
      expect(read).not.toContain("预算方案");
      const line = (await one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = ?", "om_3"))!.line;
      const visible = `src:${team}#L${line}`;
      expect((await refExcerpt(app, visible, 120, "u2"))?.text).toContain("上线时间定在周五");
      expect(await refName(app, visible, "u2")).toContain("小林");
      for (const range of ["1", `1-L${line}`, `${line}-L1`, `1#L${line}`, "999999"]) {
        const ref = `src:${team}#L${range}`;
        expect(await refExcerpt(app, ref, 120, "u2")).toBeNull();
        expect(await refName(app, ref, "u2")).toBeNull();
      }
      expect((await callTool(ctx, "search", { query: "上线时间" })).text).toContain(team);
      expect((await callTool(ctx, "search", { query: "预算方案" })).text).not.toContain(team);
      await expect(() => validateItemRefs(app, [`src:${team}#L1`], "u2", [mine], null)).rejects.toThrow(/无权引用/);
      // A long message is stored in pieces: what it says at its end is found and shown, on its line, and once if several match.
      await persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目群", messages: [msg("om_4", t0 + 3 * HOUR, LIN, `${"贴一段日志，和别的事没有关系。".repeat(300)}最后说回滚窗口是周六`)] });
      const at = (await one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = ?", "om_4"))!.line;
      const [hit, ...more] = await search(app, "回滚窗口", { userId: "owner", spaces: ["personal"], types: ["chunk"] });
      expect([hit.sourceId, hit.lineStart, hit.lineEnd, hit.snippet.includes("最后说回滚窗口是周六"), more]).toEqual([team, at, at, true, []]);
      expect((await search(app, "贴一段日志", { userId: "owner", spaces: ["personal"], types: ["chunk"] })).map((h) => [h.sourceId, h.lineStart])).toEqual([[team, at]]);
      const found = (await callTool(ctx, "search", { query: "回滚窗口" })).text;
      expect([found.includes(`材料 ${team} lark:oc_team L${at}-${at}`), found.includes("最后说回滚窗口是周六")]).toEqual([true, true]);
    } finally {
      setChatMemberListerForTests(null);
      setLarkCliForTests(null);
      app.db.close();
    }
  });
});

describe("the web page of a chat, for a member in it", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-readers-"));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    setChatMemberListerForTests(null);
    await server.close();
  });
  for (const id of ["u2", "u3"]) await createUser(app, { id, name: id });
  await linkIdentity(app, "u2", "lark", "ou_wang");
  const id = await seed(app);
  const get = async (u: string, path = "") => fetch(`${app.baseUrl}/api/sources/${id}${path}`, { headers: { authorization: `Bearer ${await createApiToken(app, u, "t")}` } });

  it("shows it to someone in the group, its text only, and nothing to someone not in it", async () => {
    setChatMemberListerForTests(async () => ({ ids: ["ou_owner", "ou_wang"], complete: true, via: "cli" }));
    await syncChatMembers(app);
    const res = await get("u2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { text: string; notes: unknown[]; asReader?: boolean };
    expect(body.text).toContain("预算方案");
    expect(body.asReader).toBe(true);
    expect(body.notes).toEqual([]);
    const chat = await get("u2", "/messages");
    expect(chat.status).toBe(200);
    expect(((await chat.json()) as { messages: unknown[] }).messages).toHaveLength(3);
    expect((await get("u3")).status).toBe(404);
  });
});

describe("documents not open to all, asked as each person with their own Feishu", () => {
  it("records each answer, and stops for someone whose Feishu does not answer", async () => {
    const { setAuthFetchForTests } = await import("../../../../src/kernel/identity/connections/providers.ts");
    const { syncMemberDocAccess } = await import("../../../../src/adapters/channels/lark/auth/lark-readers-sync.ts");
    const app = await testApp();
    try {
      for (const [id, token] of [["u2", "at_wang"], ["u3", "at_zhou"]] as const) {
        await createUser(app, { id, name: id });
        await storeConnection(app, { userId: id, provider: "lark", accountId: `on_${id}`, accountName: id, scopes: [], accessToken: token, expiresIn: 7200 });
      }
      await linkIdentity(app, "u2", "lark", "ou_wang");
      const doc = async (token: string) => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://tenant.larkoffice.com/sheets/${token}`, title: token, text: `${token}\n内容`, meta: { documentId: token } })).id;
      const yes = await doc("shtYes"), no = await doc("shtNo");
      const asked: string[] = [];
      setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        asked.push(String(url));
        if (auth === "Bearer at_zhou") return new Response(JSON.stringify({ code: 99991679, msg: "no scope" }));
        return new Response(JSON.stringify({ code: 0, data: { auth_result: String(url).includes("/shtYes/") } }));
      }) as typeof fetch);
      await syncMemberDocAccess(app, 10);
      expect(asked.every((u) => u.includes("type=sheet"))).toBe(true);
      expect(await one(app.db, "select allowed from source_access where source_id = ? and user_id = 'u2'", yes)).toEqual({ allowed: 1 });
      expect(await one(app.db, "select allowed from source_access where source_id = ? and user_id = 'u2'", no)).toEqual({ allowed: 0 });
      expect(await one(app.db, "select count(*) n from source_access where user_id = 'u3'")).toEqual({ n: 0 });
      expect(asked.filter((u) => u.includes("shtNo")).length + asked.filter((u) => u.includes("shtYes")).length).toBeLessThanOrEqual(3);
      forgetReaders(app);
      expect(await readerAccess(app, "u2", yes)).toEqual({ kind: "doc", allowed: true });
      expect(await readerAccess(app, "u2", no)).toBeNull();
    } finally {
      setAuthFetchForTests(null);
      app.db.close();
    }
  });
});

describe("who a listed member is", () => {
  it("knows them by lark-cli's id through the people Feishu told about, by email or the bot's id for them", async () => {
    const app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    try {
      await createUser(app, { id: "u2", name: "小王", email: "wang@example.com" });
      await createUser(app, { id: "u3", name: "小林" });
      // Feishu's tenant-wide id sits in lark_people.user_id; it is not an account here.
      await run(app.db, "insert into lark_people(email, name, cli_open_id, bot_open_id, user_id, updated_at) values('wang@example.com', '小王', 'ou_cli_wang', 'ou_bot_wang', 'e1f2', ?)", new Date().toISOString());
      await run(app.db, "insert into lark_people(email, name, cli_open_id, bot_open_id, user_id, updated_at) values(null, '小林', 'ou_cli_lin', 'ou_bot_lin', 'u3', ?)", new Date().toISOString());
      await linkIdentity(app, "u3", "lark", "ou_bot_lin");
      const team = await seed(app);
      setChatMemberListerForTests(async () => ({ ids: ["ou_owner", "ou_cli_wang", "ou_cli_lin"], complete: true, via: "cli" }));
      await syncChatMembers(app);
      expect((await readerAccess(app, "u2", team))?.kind).toBe("chat");
      expect((await readerAccess(app, "u3", team))?.kind).toBe("chat");
    } finally {
      setChatMemberListerForTests(null);
      app.db.close();
    }
  });
});
