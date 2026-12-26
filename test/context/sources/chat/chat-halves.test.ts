import { seqEach, seqMap } from "../../../../src/core/seq.ts";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { persistChatMessages, type LarkMessage } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { setRange } from "../../../../src/context/shared/range.ts";
import { catalog } from "../../../../src/context/sources/catalog.ts";
import { moveSource, saveArchiveRule, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { returnMemberDocs } from "../../../../src/context/sources/intake/member-moves.ts";
import { getSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { setChatCapture } from "../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

/**
 * 同一个群的两段：前半段早先被自动归到了主人的个人空间，后半段收在小林自己这里。还给他以后两份都在他那里，前半段是历史档。
 * 一个用例一个群，共用一个服务。
 */
const app = await testApp();
// 成员的个人空间，主人看不了也改不了。
app.config.members.ownerSeesPersonal = false;
await createUser(app, { id: "lin", name: "小林" });
await createUser(app, { id: "manager", name: "小赵", role: "admin" });
await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
await addMember(app, "project-a", "lin", "editor");
const server = await startServer(app, { port: 0, quiet: true });
const tokens = new Map(await seqMap(["owner", "lin", "manager"], async (id) => [id, await createApiToken(app, id)]));
afterAll(async () => {
  await server.close();
  app.db.close();
});

const DEC = Date.UTC(2026, 11, 1, 2), DAY = 86400_000;
let round = 0, CHAT = "", URI = "";
beforeEach(() => {
  CHAT = `oc_half${++round}`;
  URI = `lark:${CHAT}`;
});
afterEach(() => new Promise<void>((r) => setImmediate(r)));

/** 这个群的第 n 条。 */
const m = (n: number) => `om_${round}x${n}`;
const say = (n: number, text: string, at = DEC + n * 60_000): LarkMessage => ({ message_id: m(n), chat_id: CHAT, msg_type: "text", content: text, create_time: String(at), sender: { id: "ou_wang", name: "小王" } });
const capture = async (user: string | undefined, messages: LarkMessage[], space = user ? `personal-${user}` : "personal", archive?: string) =>
  (await persistChatMessages(app, { chatId: CHAT, spaceId: space, name: "项目 A 群", chat: { mode: "group", kind: "group" }, messages, ...(user ? { userId: user } : {}), ...(archive ? { archive } : {}) })).id!;
const call = async (method: "GET" | "POST", url: string, user = "owner", payload?: Record<string, unknown>) => {
  const r = await server.inject({ method, url, headers: { authorization: `Bearer ${tokens.get(user)}` }, payload });
  return { status: r.statusCode, body: r.json() };
};
const giveBack = (id: string, user = "owner") => call("POST", "/api/archive/homing/return", user, { id });
const found = async (user: string, q: string) => ((await call("GET", `/api/search?q=${encodeURIComponent(q)}`, user)).body.hits as { sourceId?: string }[]).map((h) => h.sourceId);
/** 从哪里采来的这个群，会写进哪一份。 */
const leads = () => all<{ space: string; id: string }>(app.db, `select origin_space "space", source_id id from source_locations where uri = ? order by origin_space`, URI);
const inSpace = (space: string) => all<{ id: string; uri: string }>(app.db, "select id, uri from sources where space_id = ? and uri like ? and deleted_at is null order by uri", space, `${URI}%`);
/** 前半段归过去，后半段接着收在小林自己这里；默认第 3 条两边都有。 */
async function halves({ word = "", before = [say(1, `对账口径${word}先按发货算`), say(2, "收到"), say(3, `周五给结论${word}`)], after = [say(3, `周五给结论${word}`), say(4, "结论是按订单算")], mode = "ai" as "ai" | "manual" } = {}) {
  const old = await capture("lin", before);
  await moveSource(app, old, "personal", "同一会话的归属", mode);
  const live = await capture("lin", after);
  expect(live).not.toBe(old);
  return { old, live };
}

describe("还给原来的人", () => {
  it("他那边已经有后半段：前半段改成历史档接在前面，正文、行号和引用都不动；他搜得到，原来那边搜不到", async () => {
    const { old, live } = await halves({ word: "甲乙丙" });
    await run(app.db, "insert into pages(id, space_id, slug, title, body, hash, updated_at) values('personal/p', 'personal', 'p', '对账', '正文', 'h', '2026-12-10')");
    await run(app.db, "insert into page_cites(page_id, source_id, line_start, line_end, hash) values('personal/p', ?, 1, 1, 'h')", old);
    await run(app.db, "insert into memories(id, space_id, kind, content, source_refs, created_at, updated_at) values('m1', 'personal', 'fact', '先按发货算', ?, '2026-12-10', '2026-12-10')", JSON.stringify([`src:${old}#L1`]));
    await run(app.db, "insert into items(id, space_id, kind, title, status, source_refs, created_at, updated_at) values('i1', 'personal', 'todo', '对账', 'open', ?, '2026-12-10', '2026-12-10')", JSON.stringify([`src:${old}#L3`]));
    const kept = async () => [await sourceText(app, old), await sourceText(app, live), await all(app.db, "select page_id, source_id, line_start, line_end from page_cites"), await all(app.db, "select source_refs from memories union all select source_refs from items"),
      await all(app.db, "select id, line_start, line_end from chunks where source_id in (?, ?) order by id", old, live), await all(app.db, "select source_id, message_id, line from lark_message_lines where source_id in (?, ?) order by source_id, line", old, live)];
    const had = await kept();
    expect(await found("owner", "甲乙丙")).toContain(old);
    await catalog(app, "personal-lin");

    expect(await giveBack(old)).toMatchObject({ status: 200, body: { id: old, spaceId: "personal-lin", uri: `${URI}@2026-12`, meta: { history: true, month: "2026-12", chatId: CHAT } } });
    expect(await getSource(app, live)).toMatchObject({ spaceId: "personal-lin", uri: URI });
    expect(await one(app.db, "select origin_key from sources where id = ?", old)).toEqual({ origin_key: `lark:chat:${CHAT}@2026-12` });
    expect(await kept()).toEqual(had);
    expect((await found("lin", "甲乙丙")).sort()).toEqual([live, old].sort());
    expect(await found("owner", "甲乙丙")).toEqual([]);
    expect((await call("GET", `/api/sources/${old}`)).status).toBe(404);
    expect([...(await catalog(app, "personal-lin")).nodes.values()].filter((n) => n.sourceId === old || n.sourceId === live).map((n) => n.title).sort()).toEqual(["2026-12", "最近"]);
    expect(await sourceRoute(app, old)).toMatchObject({ mode: "manual", pending: 0, origin_space: "personal-lin" });
    const events = await all<{ actor: string; detail: string }>(app.db, "select actor, detail from audit_events where action = 'source.give_back' and target = ?", `src:${old}`);
    expect(events.map(e => ({ ...e, detail: JSON.parse(e.detail) }))).toEqual([{ actor: "owner", detail: { title: "项目 A 群", from: "personal", to: "personal-lin" } }]);
  });

  it("两边都有的那一条：从哪份点进去都在，每条消息指着的位置读得到", async () => {
    const { old, live } = await halves();
    await giveBack(old);
    const at = (id: string, line: number) => call("GET", `/api/sources/${id}/messages?from=${line}&to=${line}`, "lin").then((r) => r.body.messages.map((x: { id: string; line: number }) => [x.id, x.line]));
    expect(await at(old, 3)).toEqual([[m(3), 3]]);
    expect(await at(live, 1)).toEqual([[m(3), 1]]);
    const rows = await all<{ id: string; source_id: string; line: number }>(app.db, "select message_id id, source_id, line from lark_messages where chat_id = ?", CHAT);
    expect(rows).toHaveLength(4);
    for (const x of rows) {
      expect((await getSource(app, x.source_id)).spaceId).toBe("personal-lin");
      expect((await sourceText(app, x.source_id)).split("\n")[x.line - 1]).toContain(`(${x.id})`);
    }
  });

  it("他那边没有这个群：直接移过去，还是接着收的那一份", async () => {
    const old = await capture("lin", [say(1, "先按发货算")]);
    await moveSource(app, old, "personal", "同一会话的归属", "ai");
    expect(await giveBack(old)).toMatchObject({ status: 200, body: { id: old, spaceId: "personal-lin", uri: URI } });
    expect((await getSource(app, old)).meta.history).toBeUndefined();
    expect(await leads()).toEqual([{ space: "personal-lin", id: old }]);
    expect(await capture("lin", [say(2, "收到")])).toBe(old);
    expect((await sourceText(app, old)).split("\n")).toHaveLength(2);
    expect(await leads()).toEqual([{ space: "personal-lin", id: old }]);
  });

  it("时间交错的接不起来：409，两份都不动", async () => {
    const { old, live } = await halves({ before: [say(1, "先按发货算"), say(5, "又说按订单算")], after: [say(3, "周五给结论"), say(4, "收到")] });
    const rows = () => all(app.db, "select * from sources where uri like ? order by id", `${URI}%`), had = await rows();
    expect(await giveBack(old)).toMatchObject({ status: 409, body: { error: expect.stringContaining("时间有重叠") } });
    expect(await rows()).toEqual(had);
    expect([(await getSource(app, old)).spaceId, (await getSource(app, live)).spaceId]).toEqual(["personal", "personal-lin"]);
  });

  it("要移的是后半段也接不起来：对方那份还是接着收的", async () => {
    const early = await capture("lin", [say(1, "先按发货算")]), late = await capture(undefined, [say(5, "按订单算")]);
    await expect(() => moveSource(app, late, "personal-lin", "本人指定空间")).rejects.toThrow("时间有重叠");
    expect([(await getSource(app, early)).uri, (await getSource(app, late)).spaceId]).toEqual([URI, "personal"]);
  });

  it("还回去以后新消息记在他自己接着收的那一份；主人那边再收到这个群，另存自己的一份", async () => {
    const { old, live } = await halves(), first = await sourceText(app, old);
    await giveBack(old);
    Object.assign(testLarkConfig(app), { appId: "cli_omem", ownerOpenId: "ou_owner" });
    await linkIdentity(app, "lin", "lark", "ou_lin", { appId: "cli_omem" });
    await storeConnection(app, { userId: "lin", provider: "lark", accountId: "on_lin", accountName: "小林", scopes: scopesFor("lark", ["messages"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
    await setChatCapture(app, "lin", { group: true });
    const next = say(9, "按订单算的表发了", Date.now() - 60_000);
    setLarkCliForTests(async (args) => args.includes("+chat-list") ? { data: { chats: [{ chat_id: CHAT, name: "项目 A 群", chat_mode: "group" }] } }
      : args.includes("+chat-messages-list") ? { data: { messages: [next], has_more: false } } : { data: { messages: [], items: [], results: [], has_more: false } });
    try { await pollMembers(app); } finally { setLarkCliForTests(null); }
    expect(await sourceText(app, live)).toContain(`(${m(9)})`);
    expect(await sourceText(app, old)).toBe(first);
    expect(await inSpace("personal")).toEqual([]);
    expect(await inSpace("personal-lin")).toEqual([{ id: live, uri: URI }, { id: old, uri: `${URI}@2026-12` }]);
    expect(await leads()).toEqual([{ space: "personal-lin", id: live }]);

    const theirs = [await sourceText(app, old), await sourceText(app, live)], own = await capture(undefined, [say(10, "主人自己收到的")]);
    expect(await inSpace("personal")).toEqual([{ id: own, uri: URI }]);
    expect([await sourceText(app, old), await sourceText(app, live)]).toEqual(theirs);
  });

  it("历史档的地址已经有了就用下一个；他把这个群设成仅私下的，接过去的也是", async () => {
    const { old, live } = await halves();
    const month = await capture("lin", [say(0, "更早的", DEC - DAY)], undefined, "2026-12");
    await setRange(app, "lin", "source", live, "private");
    expect(await giveBack(old)).toMatchObject({ status: 200, body: { uri: `${URI}@2026-12~2`, visibility: "private" } });
    expect((await getSource(app, month)).uri).toBe(`${URI}@2026-12`);
  });
});

describe("谁能还、还到哪", () => {
  it("只看材料现在在哪：成员不能把主人那边的拿走，管理员也不行", async () => {
    const { old } = await halves();
    for (const user of ["lin", "manager"]) expect((await giveBack(old, user)).status).toBe(403);
    expect((await getSource(app, old)).spaceId).toBe("personal");
  });

  it("反过来，主人的被自动归到成员那里，由成员还", async () => {
    const id = await capture(undefined, [say(1, "主人的群")]);
    await moveSource(app, id, "personal-lin", "同一会话的归属", "ai");
    expect((await giveBack(id)).status).toBe(403);
    expect(await giveBack(id, "lin")).toMatchObject({ status: 200, body: { spaceId: "personal", uri: URI } });
  });

  it("手动移过来的不放宽；没有移动记录、最近一次移动对不上的，说清楚还不了", async () => {
    const { old } = await halves({ mode: "manual" });
    expect((await giveBack(old)).status).toBe(403);
    // 主人自己移去别处又移回来以后，来处是项目 A，不是小林那里：不猜。
    await run(app.db, "update source_moves set mode = 'ai' where source_id = ?", old);
    await moveSource(app, old, "project-a", "本人指定空间");
    await moveSource(app, old, "personal", "本人指定空间");
    expect((await call("GET", `/api/sources/${old}/archive`)).body.from).toBeNull();
    await run(app.db, "update source_moves set to_space = 'project-a' where source_id = ?", old);
    expect(await giveBack(old)).toMatchObject({ status: 409, body: { error: expect.stringContaining("已经不在移去的空间") } });
    await run(app.db, "delete from source_moves where source_id = ?", old);
    expect(await giveBack(old)).toMatchObject({ status: 409, body: { error: expect.stringContaining("没有移动记录") } });
    expect((await getSource(app, old)).spaceId).toBe("personal");
  });

  it("归过来以后又判过一次、留在原处的，还是能还", async () => {
    const { old } = await halves();
    await moveSource(app, old, "personal", "讲的是个人的事", "fallback");
    expect(await giveBack(old)).toMatchObject({ status: 200, body: { spaceId: "personal-lin" } });
  });

  it("在团队空间里的照旧两边都要：不能替人退回个人空间", async () => {
    const old = await capture("lin", [say(1, "先按发货算")]);
    await moveSource(app, old, "project-a", "讲的是项目 A", "ai");
    for (const user of ["owner", "manager"]) expect((await giveBack(old, user)).status).toBe(403);
    expect((await getSource(app, old)).spaceId).toBe("project-a");
  });

  it("归位清单和材料页写着是从谁那里归过来的；设成仅私下的先不能还", async () => {
    const { old } = await halves();
    const listed = async (user: string) => ((await call("GET", "/api/archive/homing", user)).body.brought as { sourceId: string; person: string }[]).filter((b) => b.sourceId === old).map((b) => b.person);
    expect([await listed("owner"), await listed("manager")]).toEqual([["小林"], []]);
    expect((await call("GET", `/api/sources/${old}/archive`)).body.from).toBe("小林");
    await setRange(app, "owner", "source", old, "private");
    expect((await giveBack(old)).status).toBe(409);
    await setRange(app, "owner", "source", old, "mine");
    expect((await giveBack(old)).status).toBe(200);
    expect(await listed("owner")).toEqual([]);
    expect((await call("GET", `/api/sources/${old}/archive`, "lin")).body.from).toBeNull();
  });
});

describe("别的移动", () => {
  it("移进已经有后半段的团队空间也接在前面；原来的地址不再往那边写", async () => {
    const before = await capture(undefined, [say(1, "先按发货算"), say(2, "收到")]);
    const team = await capture("lin", [say(2, "收到"), say(3, "按订单算")], "project-a");
    expect(team).not.toBe(before);
    const r = await call("POST", `/api/sources/${before}/move`, "owner", { space: "project-a", hash: (await getSource(app, before)).hash, reason: "同一个群" });
    expect(r).toMatchObject({ status: 200, body: { id: before, spaceId: "project-a", uri: `${URI}@2026-12` } });
    expect(await leads()).toEqual([{ space: "project-a", id: team }]);
  });

  it("采集途中按规则改放的不接：那边的正文不会被这一份盖掉", async () => {
    const before = await capture(undefined, [say(1, "先按发货算")]);
    const team = await capture("lin", [say(7, "按订单算")], "project-a"), had = await sourceText(app, team), s = await getSource(app, before);
    const rule = await saveArchiveRule(app, { name: "项目 A 群", description: "", enabled: true, target: "project-a", conditions: { field: "uri", op: "equals", value: URI } });
    await expect(async () => upsertSource(app, { archive: true, spaceId: "personal", kind: "chat", uri: URI, title: s.title, text: `${await sourceText(app, before)}\n新的一行`, meta: s.meta })).rejects.toThrow("已有同地址材料");
    await run(app.db, "delete from archive_rules where id = ?", rule.id);
    expect(await sourceText(app, team)).toBe(had);
    expect(await getSource(app, before)).toMatchObject({ spaceId: "personal", uri: URI });
  });

  it("成员从团队空间移回自己共享过的前半段，也接在自己后来那份前面", async () => {
    const old = await capture("lin", [say(1, "先按发货算"), say(2, "收到")]);
    await moveSource(app, old, "project-a", "讲的是项目 A", "ai", undefined, undefined, { member: "lin" });
    const live = await capture("lin", [say(3, "按订单算")]);
    expect(live).not.toBe(old);
    expect((await returnMemberDocs(app, "lin", [old])).results).toEqual([{ id: old, ok: true }]);
    expect(await getSource(app, old)).toMatchObject({ spaceId: "personal-lin", uri: `${URI}@2026-12` });
    expect(await leads()).toEqual([]);
  });

  it("前半段有几千行：还一次用不了多久", async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `[2026-12-01 10:00] 小王：第 ${i + 1} 条，按发货算，明细见附件 (${m(i + 1)})`);
    const old = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: URI, title: "项目 A 群", text: lines.join("\n"), meta: { chatId: CHAT } })).id;
    await tx(app.db, () => seqEach(lines, async (text, i) => {
      await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,source_id,line,resources,reactions,mentions) values(?,?,'小王','user','text',?,?,?,?,'{}','[]','[]')", m(i + 1), CHAT, text, DEC + i * 1000, old, i + 1);
      await run(app.db, "insert into lark_message_lines(source_id,message_id,line) values(?,?,?)", old, m(i + 1), i + 1);
    }));
    await capture("lin", [say(5000, "第 5000 条，按发货算，明细见附件", DEC + 4999_000), say(6000, "后半段", DEC + DAY)]);
    const t0 = performance.now();
    await moveSource(app, old, "personal-lin", "只量移动本身");
    const ms = Math.round(performance.now() - t0);
    console.info(`[测量] 5000 行的前半段移过去占主线程 ${ms} ms`);
    expect(ms).toBeLessThan(2000);
    expect((await getSource(app, old)).uri).toBe(`${URI}@2026-12`);
    expect((await sourceText(app, old)).split("\n")).toHaveLength(5000);
  });
});
