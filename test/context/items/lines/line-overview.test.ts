import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import * as db from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { teamLineOverview, teamLineProgressItems } from "../../../../src/context/items/members/line-overview.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { listItems, upsertItem, type Item } from "../../../../src/context/items/store.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { loadRole, prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { ensureConversation } from "../../../../src/kernel/agent/session/threads.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { testApp } from "../../../helpers.ts";

const now = Date.parse("2026-12-08T04:00:00Z");
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
let app: Awaited<ReturnType<typeof testApp>>;
let line: Item;

beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Tokyo";
  await createSpace(app, { id: "proj", name: "项目 A" });
  for (const [id, name] of [["xw", "小王"], ["xl", "小林"]]) {
    await createUser(app, { id, name });
    await addMember(app, "proj", id, "contributor");
    for (const cap of ["work.view", "items.view"]) await db.run(app.db,
      "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,'space','proj','allow',?,?,?)",
      id, cap, ago(10), "xw", ago(10));
  }
  line = await upsertItem(app, undefined, { userId: "xw", kind: "line", spaceId: "proj", title: "项目 A" }, "user");
  await addPerson(app, line.id, "xl", {}, "xw");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.events.emit("close");
  app.db.close();
  await new Promise<void>(r => setImmediate(r));
});

async function item(id: string, user: string, o: Partial<Item> = {}) {
  await db.run(app.db, `insert into items(id,user_id,space_id,parent_id,title,kind,status,created_at,updated_at,waiting_on,due_at,closed_at,source_refs)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, user, o.spaceId ?? "proj", o.parentId ?? line.id, o.title ?? id, o.kind ?? "todo",
    o.status ?? "open", ago(30), o.updatedAt ?? ago(1), o.waitingOn ?? null, o.dueAt ?? null, o.closedAt ?? null, JSON.stringify(o.sourceRefs ?? []));
}
async function event(id: string, days: number, actor: string, kind: string, refs: string[] = []) {
  await db.run(app.db, "insert into item_events(item_id,at,actor,kind,text,source_refs) values(?,?,?,?,?,?)", id, ago(days), actor, kind, "进展", JSON.stringify(refs));
}
async function material(id: string, kind: string, ref: string) {
  await db.run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,?,?,?)", id, kind, ref, ago(1));
}

it("按人统计全部可见事项，按逾期、停滞天数、临期排序，同一对成员的等待只列一行", async () => {
  await item("plain", "xl");
  await item("soon", "xl", { dueAt: ago(-3), waitingOn: "等外部确认" });
  await item("late", "xw", { dueAt: "2026-12-08T12:30:00+09:00", kind: "waiting", status: "waiting", waitingOn: "小林" });
  await item("stalled", "xw", { updatedAt: ago(7), waitingOn: "user:xl", status: "snoozed" });
  await item("oldest", "xl", { updatedAt: ago(9), dueAt: ago(-4), parentId: "plain" });
  await item("done", "xw", { status: "done", closedAt: ago(1), waitingOn: "小林" });
  await item("expired", "xl", { status: "expired", closedAt: ago(7) });
  await item("draft", "xw", { status: "candidate" });
  const v = await teamLineOverview(app, line.id, "xw", now);
  expect(v.line).toEqual({ id: line.id, title: "项目 A", ownerId: "xw", spaceId: "proj" });
  expect(v.generatedAt).toBe(ago(0));
  expect(v.people).toEqual([
    { userId: "xw", name: "小王", open: 2, stalled: 1, waiting: 2, dueSoon: 1, closedThisWeek: 1 },
    { userId: "xl", name: "小林", open: 3, stalled: 1, waiting: 1, dueSoon: 1, closedThisWeek: 0 },
  ]);
  expect(v.items.map(i => i.id)).toEqual(["late", "oldest", "stalled", "soon", "plain"]);
  expect(v.items[0]).toEqual({ id: "late", title: "late", kind: "waiting", status: "waiting", ownerId: "xw",
    waitingOn: "小林", blockedBy: "xl", dueAt: "2026-12-08T12:30:00+09:00", lastProgressAt: ago(1), stalledDays: 0 });
  expect(v.items[3]).toMatchObject({ waitingOn: "等外部确认", blockedBy: null });
  expect(v.waits).toEqual([{ from: "xw", to: "xl", itemIds: ["late", "stalled"] }]);
  expect(v.more).toBe(false);
  // 不带天数时跟着设置走：和每天问进度用的是同一个门槛。
  const before = app.config.work.teamLines.stallDays;
  app.config.work.teamLines.stallDays = 8;
  try {
    expect((await teamLineOverview(app, line.id, "xw", now)).people.map(p => p.stalled)).toEqual([0, 1]);
    expect((await teamLineOverview(app, line.id, "xw", now, 5)).people.map(p => p.stalled)).toEqual([1, 1]);
  } finally { app.config.work.teamLines.stallDays = before; }
});

it("按最后一条进展算天数，只有系统事件时用更新时间，刚好到门槛时还没超过", async () => {
  await item("automatic", "xw", { updatedAt: ago(9) });
  await event("automatic", 3, "system", "updated");
  await event("automatic", 2, "host", "note", ["src:a#L1"]);
  await event("automatic", 1, "agent", "reminded", ["src:a#L1"]);
  await item("manual", "xl");
  await event("manual", 8, "user", "updated");
  await event("manual", 6, "user", "note");
  await event("manual", 2, "agent", "expiry-review");
  await item("stage", "xl");
  await event("stage", 7, "person", "stage");
  await item("boundary", "xw");
  await event("boundary", 5, "agent", "note", ["src:b#L2"]);
  const v = await teamLineOverview(app, line.id, "xl", now);
  expect(v.items.map(i => [i.id, i.lastProgressAt, i.stalledDays])).toEqual([
    ["automatic", ago(9), 9], ["stage", ago(7), 7], ["manual", ago(6), 6], ["boundary", ago(5), 0],
  ]);
  expect((await teamLineOverview(app, line.id, "xl", now, 7)).people.map(p => p.stalled)).toEqual([1, 0]);
});

it("本周关闭从配置时区的周一零点算起", async () => {
  await item("sunday", "xl", { status: "done", closedAt: "2026-12-06T14:59:59.999Z" });
  await item("monday", "xl", { status: "cancelled", closedAt: "2026-12-06T15:00:00.000Z" });
  await item("tuesday", "xl", { status: "expired", closedAt: ago(0) });
  expect((await teamLineOverview(app, line.id, "xw", now)).people[1].closedThisWeek).toBe(2);
  app.config.timezone = "UTC";
  expect((await teamLineOverview(app, line.id, "xw", now)).people[1].closedThisWeek).toBe(1);
});

it("个人空间和别的空间里看不到的不带进来；本空间里读不到的只进汇总，不进明细", async () => {
  await createUser(app, { id: "xz", name: "小周" });
  await createSpace(app, { id: "other", name: "项目 B" });
  await item("public", "xl");
  await item("extra", "xz", { waitingOn: "小王" });
  const before = await teamLineOverview(app, line.id, "xw", now);
  expect(before.people[2]).toMatchObject({ userId: "xz", name: "小周", open: 1 });
  await item("private", "xl", { spaceId: personalSpaceId("xl"), dueAt: ago(1), waitingOn: "小王" });
  await item("away", "xl", { spaceId: "other", status: "done", closedAt: ago(1) });
  await item("hidden-person", "hidden", { spaceId: "other" });
  expect(await teamLineOverview(app, line.id, "xw", now)).toEqual(before);
  await item("waiting", "xl", { status: "waiting", waitingOn: "小王" });
  await item("nested", "xl", { parentId: "waiting" });
  const after = await teamLineOverview(app, line.id, "xw", now);
  expect(after.people[1]).toEqual({ ...before.people[1], open: 3, waiting: 1 });
  expect(after.waits).toContainEqual({ from: "xl", to: "xw", itemIds: [], hidden: 1 });
  expect(after).toMatchObject({ items: before.items, noChat: before.noChat, hidden: 2 });
  // 小林自己看，这几件都是他的，明细也有。他个人空间里的只有他看得到。
  const own = await teamLineOverview(app, line.id, "xl", now);
  expect(own.items.map(i => i.id)).toEqual(expect.arrayContaining(["waiting", "nested", "private"]));
});

it("线的主人和跟进人看到的件数一样，都和各人自己的事项页对得上", async () => {
  await item("a", "xw");
  await item("b", "xw", { status: "waiting", waitingOn: "小林" });
  await item("c", "xw", { status: "snoozed" });
  await item("d", "xl", { status: "waiting", waitingOn: "小王", dueAt: ago(-1) });
  await item("e", "xl", { status: "waiting", updatedAt: ago(9) });
  const counts = async (viewer: string) => (await teamLineOverview(app, line.id, viewer, now)).people;
  expect(await counts("xw")).toEqual(await counts("xl"));
  expect((await counts("xw")).map(p => [p.userId, p.open, p.stalled, p.waiting, p.dueSoon])).toEqual([["xw", 3, 0, 1, 0], ["xl", 2, 1, 1, 1]]);
  for (const { userId, open } of await counts("xw"))
    expect(await listItems(app, { userId, status: "active", parentId: line.id, limit: 100 })).toHaveLength(open);
});

it("事项的会话只管这件，线绑定会话后整条线都有地方问", async () => {
  await item("chat", "xw");
  await item("none", "xl");
  const c = await ensureConversation(app, { spaceId: "proj", title: "项目 A 的讨论" });
  await material("chat", "conversation", c);
  expect((await teamLineOverview(app, line.id, "xw", now)).noChat).toEqual(["none"]);
  await material(line.id, "conversation", c);
  expect((await teamLineOverview(app, line.id, "xw", now)).noChat).toEqual([]);
});

it("材料、聊天引用和当前发现都能关联群，移除的群不再算，线手动添加的群适用于全线", async () => {
  const s = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_proj@2026-12", title: "项目 A", text: "准备交付" });
  await item("cited", "xw", { sourceRefs: [`src:${s.id}#L1`] });
  await item("attached", "xw");
  await material("attached", "source", s.id);
  await item("found", "xl");
  await db.run(app.db, `insert into source_findings(id,source_id,item_id,chat_id,kind,summary,"by",created_at,updated_at)
    values('f1',?,'found','oc_proj','progress','准备交付','user:xl',?,?)`, s.id, ago(2), ago(2));
  await item("none", "xl");
  const missing = async () => (await teamLineOverview(app, line.id, "xl", now)).noChat;
  expect(await missing()).toEqual(["none"]);
  await db.run(app.db, "update sources set visibility = 'restricted' where id = ?", s.id);
  expect(await missing()).toEqual(["none"]);
  await db.run(app.db, "insert into item_chat_follow(item_id,chat_id,state,updated_at) values('cited','oc_proj','removed',?)", ago(1));
  expect(await missing()).toEqual(["cited", "none"]);
  const ctx = await saveContext(app, { kind: "item", itemId: line.id, dropped: ["oc_proj"] });
  expect(await missing()).toEqual(["attached", "cited", "found", "none"]);
  await saveContext(app, { kind: "item", id: ctx.id, chats: ["oc_new"], added: ["oc_new"] });
  expect(await missing()).toEqual([]);
});

it("问进度先取事项最近有消息的群，再用线绑定的群，忽略私聊和移除的群", async () => {
  app.config.work.teamLines.ask = "group";
  const source = (chat: string) => upsertSource(app, { spaceId: "proj", kind: "chat", uri: `lark:${chat}`, title: "项目 A", text: "准备交付" });
  await item("linked", "xl", { sourceRefs: [`src:${(await source("oc_recent")).id}#L1`] });
  await material("linked", "source", (await source("oc_old")).id);
  await material("linked", "source", (await source("oc_private")).id);
  await db.run(app.db, "insert into lark_cursors(chat_id,chat_mode) values('oc_private','p2p')");
  for (const [i, chat] of ["oc_old", "oc_recent", "oc_private", "oc_line"].entries())
    await db.run(app.db, "insert into lark_messages(chat_id,message_id,create_ms) values(?,?,?)", chat, `om_${i}`, now - 10 + i);
  await item("plain", "xl");
  await material("plain", "conversation", await ensureConversation(app, { spaceId: "proj" }));
  const groups = async () => Object.fromEntries((await teamLineProgressItems(app, line, now, 5)).map(i => [i.id, i.chatId]));
  expect(await groups()).toEqual({ linked: "oc_recent", plain: null });
  const c = await saveContext(app, { kind: "item", itemId: line.id, chats: ["oc_line"], added: ["oc_line"] });
  expect(await groups()).toEqual({ linked: "oc_recent", plain: "oc_line" });
  await db.run(app.db, "insert into item_chat_follow(item_id,chat_id,state,updated_at) values('linked','oc_recent','removed',?)", ago(1));
  expect((await groups()).linked).toBe("oc_old");
  await saveContext(app, { id: c.id, kind: "item", dropped: ["oc_old"] });
  expect((await groups()).linked).toBe("oc_line");
});

it("按事项挂的飞书话题取群，机器人私聊不算", async () => {
  app.config.work.teamLines.ask = "group";
  await item("thread", "xl");
  for (const [i, chat] of ["oc_a", "oc_b", "oc_private"].entries()) {
    const c = await ensureConversation(app, { spaceId: "proj", channel: "lark", externalId: chat + "#omt_topic" });
    await db.run(app.db, "update conversations set settings = ? where id = ?", JSON.stringify({ group: chat !== "oc_private" }), c);
    await db.run(app.db, "insert into messages(id,conversation_id,role,text,created_at) values(?,?,'user','进展',?)", `msg_${i}`, c, ago(4 - i));
    await material("thread", "conversation", c);
  }
  await db.run(app.db, "insert into lark_messages(chat_id,message_id,create_ms) values('oc_a','om_elsewhere',?)", now - 10);
  expect((await teamLineProgressItems(app, line, now, 5))[0].chatId).toBe("oc_b");
});

it("线主人失去读取权限后，该线没有能问的事项", async () => {
  app.config.work.teamLines.ask = "group";
  await item("task", "xl", { updatedAt: ago(6) });
  await db.run(app.db, "update users set disabled_at=? where id='xw'", ago(1));
  expect(await teamLineProgressItems(app, line, now, 5)).toEqual([]);
});

it("巡看本空间里挂着的全部事项，主人读不到的也在，跳过独自推进和先放着的事", async () => {
  app.config.work.teamLines.ask = "group";
  await item("solo", "xw");
  await item("later", "xw", { status: "snoozed", waitingOn: "小林" });
  await item("hidden", "xl", { status: "waiting" });
  await item("away", "xw", { spaceId: personalSpaceId("xw"), waitingOn: "小林" });
  await item("together", "xw", { waitingOn: "user:xl" });
  await item("parent", "xw");
  await item("child", "xl", { parentId: "parent" });
  await item("stage", "xw");
  await db.run(app.db, "insert into item_flows(item_id,flow_id,definition,started_by,started_at,updated_at) values('stage','f','{}','xw',?,?)", ago(9), ago(9));
  await db.run(app.db, "insert into item_stages(item_id,stage_id,state,assignee,since,updated_at) values('stage','s','doing','xl',?,?)", ago(9), ago(9));
  await db.withinTx(app.db, async () => {
    for (let i = 0; i < 200; i++) await item(`task-${i}`, "xl", { updatedAt: ago(8) });
  });
  const ids = (await teamLineProgressItems(app, line, now, 5)).map(i => i.id);
  expect(ids).toHaveLength(205);
  expect(ids.slice(200)).toEqual(["hidden", "parent", "stage", "together", "child"]);
});

it("线详情同类权限，读不到返回 403 或 404，个人线和没挂人的线返回 400", async () => {
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  try {
    const get = async (id: string, user: string, query = "") => server.inject({
      method: "GET", url: `/api/work/lines/${id}/overview${query}`, headers: { authorization: `Bearer ${await createApiToken(app, user, "test")}` },
    });
    await item("visible", "xw", { updatedAt: new Date(Date.now() - 4 * 86_400_000).toISOString() });
    expect((await get(line.id, "xl")).json().items[0].stalledDays).toBe(0);
    expect((await get(line.id, "xl", "?stallDays=3")).json().items[0].stalledDays).toBe(4);
    await createUser(app, { id: "out", name: "小周" });
    expect([403, 404]).toContain((await get(line.id, "out")).statusCode);
    await db.run(app.db, "update member_capability_overrides set effect='deny' where user_id='xl' and capability='items.view'");
    expect((await get(line.id, "xl")).statusCode).toBe(404);
    for (const spaceId of ["proj", personalSpaceId("xw")]) {
      const other = await upsertItem(app, undefined, { spaceId, kind: "line", userId: "xw", title: "另一个需求" });
      const response = await get(other.id, "xw");
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain("共同的线");
    }
  } finally { await server.close(); }
});

it("300 件和 1 件的查询次数相同，截到 200 件后保留全量汇总、等待和没处问的清单", async () => {
  const all = vi.spyOn(db, "all"), one = vi.spyOn(db, "one");
  const measure = async () => {
    all.mockClear(); one.mockClear();
    const view = await teamLineOverview(app, line.id, "xl", now);
    expect(all.mock.calls.filter(([, sql]) => sql.includes("item_events"))).toHaveLength(1);
    return { view, reads: all.mock.calls.length + one.mock.calls.length };
  };
  await item("first", "xw", { waitingOn: "小林" });
  const small = await measure();
  await db.withinTx(app.db, async () => {
    for (let i = 1; i < 300; i++) {
      await item(`task-${i}`, "xw", { waitingOn: "小林" });
      await event(`task-${i}`, 8, "user", "note");
    }
  });
  const { reads, view } = await measure();
  expect(reads).toBe(small.reads);
  expect(view.items).toHaveLength(200);
  expect(view.more).toBe(true);
  expect(view.people[0]).toMatchObject({ open: 300, waiting: 300, stalled: 299 });
  expect(view.waits[0].itemIds).toHaveLength(300);
  expect(view.noChat).toHaveLength(300);
});

it("写工作近况和简报的后台角色能读共同的线的近况，别的后台角色不带", () => {
  for (const role of ["item-follow", "flow-reconcile", "commit-claim", "heartbeat", "supervisor"] as const) expect(loadRole(role, app).tools, role).not.toContain("read_line_overview");
  for (const role of ["work-state", "brief"] as const) {
    expect(loadRole(role, app).tools, role).toEqual(expect.arrayContaining(["read_item", "read_line_overview"]));
  }
});

it("主助手的只读工具遵守成员和本次空间范围，长明细截断后保留两人的汇总", async () => {
  app.baseUrl = "http://127.0.0.1:1";
  const at = new Date().toISOString();
  await item("a", "xw", { title: "准备交付", waitingOn: "小林", updatedAt: at });
  await item("private", "xw", { title: "个人事项", spaceId: personalSpaceId("xw") });
  await item("away", "xl", { title: "范围外事项", spaceId: personalSpaceId("xl") });
  for (let i = 0; i < 40; i++) await item(`long-${i}`, "xl", { title: "交付细节".repeat(30), updatedAt: at });
  const prepared = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "proj", userId: "xl", spaces: ["proj"], runId: null });
  try {
    const ctx = (await toolContextForToken(app, prepared.token))!;
    const result = await callTool(ctx, "read_line_overview", { line: line.id, stallDays: 3 });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("小王｜1｜0｜1｜0｜0");
    expect(result.text).toContain("小林｜40｜0｜0｜0｜0");
    expect(result.text).toContain("小王在等小林");
    expect(result.text).not.toMatch(/个人事项|范围外事项/);
    expect(result.text.length).toBeLessThanOrEqual(3000);
    expect(result.text.endsWith("…")).toBe(true);
    const denied = await callTool({ ...ctx, spaces: [personalSpaceId("xl")] }, "read_line_overview", { line: line.id });
    expect(denied.isError).toBe(true);
  } finally { await revokeToolToken(prepared.token); }
});
