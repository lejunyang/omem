import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgetReaders, readerAccess, readerChats } from "../src/auth/chat-readers.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { persistChatMessages } from "../src/channels/lark-messages.ts";
import type { App } from "../src/core/app.ts";
import { one, run } from "../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId, updateUser } from "../src/core/users.ts";
import { validateItemRefs } from "../src/items/evidence.ts";
import { upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

const HOUR = 3_600_000;
const text = (t: string) => JSON.stringify({ text: t });
const msg = (id: string, at: number, who: [string, string], t: string) => ({ message_id: id, create_time: String(at), msg_type: "text", content: text(t), sender: { id: who[0], name: who[1] } });
const OWNER_ID: [string, string] = ["ou_owner", "本人"];
const WANG: [string, string] = ["ou_wang", "小王"];
const LIN: [string, string] = ["ou_lin", "小林"];

describe("a member reads the groups they speak in, though the group is filed in the owner's space", () => {
  let app: App;
  let team: string, pair: string, old: string, doc: string;
  const mine = personalSpaceId("u2");
  const t0 = Date.now() - 5 * 24 * HOUR;
  let ctx: ToolContext;

  beforeAll(() => {
    app = testApp();
    createUser(app, { id: "u2", name: "小王" });
    linkIdentity(app, "u2", "lark", "ou_wang");
    // A group: talk before 小王's first message there stays hidden, what follows is theirs to read.
    persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目群", messages: [
      msg("om_1", t0, OWNER_ID, "早先的讨论：预算方案先不公开"),
      msg("om_2", t0 + HOUR, LIN, "我把旧报价发给本人了"),
      msg("om_3", t0 + 2 * HOUR, WANG, "我进群了，看看进度"),
      msg("om_4", t0 + 3 * HOUR, LIN, "新进展：上线时间定在周五 https://tenant.larkoffice.com/docx/doxTeam"),
    ] });
    // A private chat between the owner and 小王 stays the owner's.
    persistChatMessages(app, { chatId: "oc_pair", spaceId: "personal", name: "小王", messages: [msg("om_p1", t0, WANG, "私聊里说的上线时间"), msg("om_p2", t0 + HOUR, OWNER_ID, "好的")] });
    run(app.db, "insert into lark_cursors(chat_id, chat_mode) values('oc_pair', 'p2p')");
    // A group 小王 has not spoken in for months.
    const longAgo = Date.now() - 90 * 24 * HOUR;
    persistChatMessages(app, { chatId: "oc_old", spaceId: "personal", name: "旧群", messages: [msg("om_o1", longAgo, WANG, "旧群里的上线时间"), msg("om_o2", longAgo, LIN, "嗯"), msg("om_o3", longAgo, OWNER_ID, "好")] });
    team = one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_team'")!.id;
    pair = one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_pair'")!.id;
    old = one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_old'")!.id;
    // A document linked in the group after 小王 arrived, filed in the owner's space.
    doc = upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doxTeam", title: "上线计划", text: "上线计划\n周五上线，先灰度一成", meta: { documentId: "doxTeam" } }).id;
    run(app.db, "insert or ignore into lark_doc_links(token, message_id, chat_id) values('doxTeam', 'om_4', 'oc_team')");
    ctx = { app, runId: null, spaceId: mine, spaces: [mine], tools: null, actor: "agent", userId: "u2" };
  });
  afterAll(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

  it("knows the groups from their own messages, recently, and never a private chat", () => {
    const chats = readerChats(app, "u2");
    expect([...chats.keys()]).toEqual(["oc_team"]);
    expect(chats.get("oc_team")).toBe(t0 + 2 * HOUR);
    expect(readerAccess(app, "u2", pair)).toBeNull();
    expect(readerAccess(app, "u2", old)).toBeNull();
    expect(readerChats(app, "owner").size).toBe(0);
  });

  it("reads the chat from their first message on, and searches only that part", async () => {
    const read = await callTool(ctx, "read_source", { source: team });
    expect(read.isError).toBeFalsy();
    expect(read.text).toContain("上线时间定在周五");
    expect(read.text).not.toContain("预算方案");
    expect(read.text).toMatch(/2 行早于你在这个群第一次发言/);
    expect((await callTool(ctx, "read_source", { source: team, from: 1, to: 2 })).text).toMatch(/不提供/);
    expect((await callTool(ctx, "read_source", { source: "msg:om_4" })).text).toContain("上线时间定在周五");
    expect((await callTool(ctx, "read_source", { source: "msg:om_1" })).isError).toBe(true);
    expect((await callTool(ctx, "read_source", { source: pair })).isError).toBe(true);

    const found = (await callTool(ctx, "search", { query: "上线时间" })).text
    expect(found).toContain(team);
    expect(found).not.toContain(pair);
    expect(found).not.toContain(old);
    expect((await callTool(ctx, "search", { query: "预算方案" })).text).not.toContain(team);
  });

  it("cites only the lines they may see", () => {
    const line = one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = 'om_4'")!.line;
    expect(() => validateItemRefs(app, [`src:${team}`, `src:${team}#L${line}`], "u2", [mine], null)).not.toThrow();
    expect(() => validateItemRefs(app, [`src:${team}#L1`], "u2", [mine], null)).toThrow(/无权引用/);
    // Not for someone else's item (no caller given), nor for a private chat.
    expect(() => validateItemRefs(app, [`src:${team}`], "u2", [mine])).toThrow(/无权引用/);
    expect(() => validateItemRefs(app, [`src:${pair}`], "u2", [mine], null)).toThrow(/无权引用/);
  });

  it("a document linked there is read when Feishu says they may view it", async () => {
    expect(readerAccess(app, "u2", doc)).toEqual({ kind: "doc", allowed: "check" });
    // No connection to ask with: kept out.
    expect((await callTool(ctx, "read_source", { source: doc })).isError).toBe(true);
    run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?, 'u2', 1, ?)", doc, new Date().toISOString());
    expect((await callTool(ctx, "read_source", { source: doc })).text).toContain("先灰度一成");
    expect((await callTool(ctx, "search", { query: "灰度" })).text).toContain(doc);
  });

  it("not what the owner restricted, nor for a disabled account or a run kept to one space", async () => {
    run(app.db, "update sources set visibility = 'restricted' where id = ?", team);
    forgetReaders(app);
    expect(readerAccess(app, "u2", team)).toBeNull();
    run(app.db, "update sources set visibility = 'space' where id = ?", team);
    expect((await callTool({ ...ctx, spaces: ["personal-other"] }, "read_source", { source: team })).isError).toBe(true);
    updateUser(app, "u2", { disabled: true });
    forgetReaders(app);
    expect(readerAccess(app, "u2", team)).toBeNull();
    updateUser(app, "u2", { disabled: false });
    forgetReaders(app);
    expect(readerAccess(app, "u2", team)?.kind).toBe("chat");
  });
});

describe("the web page of a group's chat, for a member in it", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { boot } = await import("../src/main.ts");
  const { createApiToken } = await import("../src/core/users.ts");
  const home = mkdtempSync(join(tmpdir(), "omem-readers-"));
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(() => { server.close(); });
  const t0 = Date.now() - 2 * 24 * HOUR;
  for (const id of ["u2", "u3"]) createUser(app, { id, name: id });
  linkIdentity(app, "u2", "lark", "ou_wang");
  persistChatMessages(app, { chatId: "oc_web", spaceId: "personal", name: "项目群", messages: [
    msg("om_w1", t0, OWNER_ID, "早先的预算方案"), msg("om_w2", t0 + HOUR, LIN, "旧报价"),
    msg("om_w3", t0 + 2 * HOUR, WANG, "我来了"), msg("om_w4", t0 + 3 * HOUR, LIN, "周五上线"),
  ] });
  const id = one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_web'")!.id;
  const get = (u: string) => fetch(`${app.baseUrl}/api/sources/${id}`, { headers: { authorization: `Bearer ${createApiToken(app, u, "t")}` } });

  it("shows their part only, and nothing to someone not in the group", async () => {
    const res = await get("u2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { text: string; notes: unknown[]; asReader?: boolean };
    expect(body.text).toContain("周五上线");
    expect(body.text).not.toContain("预算方案");
    expect(body.text).toContain("第一次发言之前的消息");
    expect(body.asReader).toBe(true);
    expect((await get("u3")).status).toBe(404);
    const chat = await fetch(`${app.baseUrl}/api/sources/${id}/messages`, { headers: { authorization: `Bearer ${createApiToken(app, "u2", "t")}` } });
    expect(chat.status).toBe(200);
    const shown = ((await chat.json()) as { messages: { content: string }[] }).messages.map((m) => m.content).join("\n");
    expect(shown).toContain("周五上线");
    expect(shown).not.toContain("预算方案");
  });
});
