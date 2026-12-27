import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { appendToSource, upsertSource } from "../../../src/context/sources/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { addChange, allNoted, lineTimeline, recordChange, sourceKeys } from "../../../src/context/items/changes/changes.ts";
import { defineMetric, recordPoints } from "../../../src/context/metrics/metrics.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

async function setup() {
  const app = await testApp(); apps.push(app);
  const line = await upsertItem(app, undefined, { title: "示例商城退款", kind: "line" }, "user");
  const item = await upsertItem(app, undefined, { title: "部分发货的退款" }, "user");
  await run(app.db, "update items set parent_id=? where id=?", line.id, item.id);
  const chat = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_demo", title: "退款群", lines: ["开始"], meta: { chatId: "oc_demo" } });
  let n = 1;
  const say = async (text: string, id = `om_${n + 1}`) => {
    n++;
    await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_demo", title: "退款群", lines: [text] });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,content,create_ms) values(?,?,?,?,?,?,?,?)", id, "oc_demo", chat.id, n, "user", "小王", text, Date.now());
    return `src:${chat.id}#L${n}`;
  };
  return { app, line, item, chat, say };
}
const rows = (app: App, itemId: string) => all<{ id: string; type: string; summary: string; due: string | null; origin: string; added: string | null; source_key: string | null }>(app.db, "select id,type,summary,due,origin,added,source_key from item_changes where item_id=? order by at", itemId);

describe("变化台账：一件事只记一次", () => {
  it("同一条消息从两路进来只留一条；后来更具体的更新原行并记下谁补的", async () => {
    const t = await setup();
    const ref = await t.say("小王：退款上线改到下周五");
    // The assistant noted it from the group (upsert_item change_type), then item-follow read the same message.
    const first = await addChange(t.app, { itemId: t.item.id, type: "deadline", summary: "提到上线要改期", refs: [ref], origin: "owner", runId: "r_owner" });
    const again = await recordChange(t.app, { itemId: t.item.id, type: "deadline", summary: "提到上线要改期", refs: [ref], origin: "follow", runId: "r_follow" });
    expect(again).toMatchObject({ id: first, created: false, updated: false });
    const more = await recordChange(t.app, { itemId: t.item.id, type: "deadline", summary: "上线改到下周五（12 月 4 日）", due: "2026-12-04", refs: [ref], origin: "follow", runId: "r_follow2" });
    expect(more).toMatchObject({ id: first, created: false, updated: true });
    const [row] = await rows(t.app, t.item.id);
    expect(await rows(t.app, t.item.id)).toHaveLength(1);
    expect(row).toMatchObject({ origin: "owner", summary: "上线改到下周五（12 月 4 日）", due: "2026-12-04", source_key: "lark:om_2" });
    expect(JSON.parse(row.added!)).toEqual([expect.objectContaining({ origin: "follow", runId: "r_follow2", fields: expect.arrayContaining(["due", "summary"]) })]);
    // The timeline says who noted it first and who added to it.
    expect((await lineTimeline(t.app, t.line.id))[0]).toMatchObject({ origin: "owner", runId: "r_owner", sourceKey: "lark:om_2", added: [expect.objectContaining({ origin: "follow" })] });
  });

  it("不同变化类型、不同事项各留一条", async () => {
    const t = await setup();
    const ref = await t.say("小王：运费也要退，另外下周五上线");
    const other = await upsertItem(t.app, undefined, { title: "运费规则" }, "user");
    await recordChange(t.app, { itemId: t.item.id, type: "scope", summary: "运费也要退", refs: [ref], origin: "follow" });
    await recordChange(t.app, { itemId: t.item.id, type: "deadline", summary: "下周五上线", refs: [ref], origin: "follow" });
    await recordChange(t.app, { itemId: other.id, type: "scope", summary: "运费也要退", refs: [ref], origin: "owner" });
    expect((await rows(t.app, t.item.id)).map((r) => r.type).sort()).toEqual(["deadline", "scope"]);
    expect(await rows(t.app, other.id)).toHaveLength(1);
  });

  it("同一条消息在两份材料里是同一个键；文档的行挪了位置也认得出", async () => {
    const t = await setup();
    const ref = await t.say("小王：退款走原路", "om_same");
    const copy = await appendToSource(t.app, { spaceId: "personal", kind: "chat", uri: "lark:oc_demo#copy", title: "退款群（另一份）", lines: ["别的", "小王：退款走原路"] });
    await run(t.app.db, "insert into lark_message_lines(source_id,message_id,line) values(?,?,2)", copy.id, "om_same");
    expect(await sourceKeys(t.app, [`src:${copy.id}#L2`])).toEqual(await sourceKeys(t.app, [ref]));
    const doc = await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:plan", title: "退款方案", text: "背景\n退商品款\n七天内原路退回" });
    const before = await sourceKeys(t.app, [`src:${doc.id}#L2-L3`]);
    await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:plan", title: "退款方案", text: "背景\n新加的一行\n退商品款\n七天内原路退回" });
    expect(await sourceKeys(t.app, [`src:${doc.id}#L3-L4`])).toEqual(before);
    // Memories, items and plain words are no source.
    expect(await sourceKeys(t.app, ["mem:m_1", "item:i_1", "随便一句"])).toEqual([]);
  });

  it("判断是否已经记过时，消息编号逐字匹配", async () => {
    const t = await setup();
    const seen = await t.say("计划已确认", "om_aXb");
    const another = await t.say("上线时间仍未确认", "om_a_b");
    const lower = await t.say("还要再测一次", "om_axb");
    await recordChange(t.app, { itemId: t.item.id, type: "scope", summary: "计划已确认", refs: [seen], origin: "follow" });
    expect(await allNoted(t.app, t.item.id, [seen])).toBe(true);
    expect(await allNoted(t.app, t.item.id, [another])).toBe(false);
    expect(await allNoted(t.app, t.item.id, [lower])).toBe(false);
  });

  it("一条来源里有十多项不同的决定，每项都能按原样重放", async () => {
    const t = await setup();
    const put = (n: number) => addChange(t.app, { itemId: t.item.id, type: "decision", summary: `第 ${n} 项决定`, source: "event:choices", origin: "owner", runId: "r_demo" });
    const ids: (string | null)[] = [];
    for (let i = 0; i < 12; i++) ids.push(await put(i));
    expect(new Set(ids).size).toBe(12);
    expect(await put(11)).toBe(ids[11]);
    expect(await rows(t.app, t.item.id)).toHaveLength(12);
  });

  it("同一批决定的依据部分重叠时，编号不冲突", async () => {
    const t = await setup();
    const put = (summary: string, refs: string[]) => addChange(t.app, { itemId: t.item.id, type: "decision", summary, refs, origin: "owner", runId: "r_demo" });
    await put("先做退款", ["msg:a", "msg:c"]);
    await put("按单退费", ["msg:b", "msg:c"]);
    const last = await put("下周验收", ["msg:b"]);
    expect(await put("下周验收", ["msg:b"])).toBe(last);
    expect(await rows(t.app, t.item.id)).toHaveLength(3);
  });

  it("本人处理过的变化，后来者不改它的说法", async () => {
    const t = await setup();
    const ref = await t.say("小王：要不要也退运费");
    const id = (await addChange(t.app, { itemId: t.item.id, type: "scope", summary: "问要不要退运费", refs: [ref], origin: "owner" }))!;
    await run(t.app.db, "update item_changes set status='dismissed' where id=?", id);
    await recordChange(t.app, { itemId: t.item.id, type: "scope", summary: "小王提出运费也要退，原因是部分发货", detail: "群里说的", refs: [ref], origin: "follow" });
    expect(await one(t.app.db, "select summary, detail, status from item_changes where id=?", id)).toEqual({ summary: "问要不要退运费", detail: null, status: "dismissed" });
  });

  it("同一次越线记两遍只有一条；没有键的旧行照常显示", async () => {
    const t = await setup();
    const m = await defineMetric(t.app, { name: "退款时长", baseline: 10, query: "退款记录", itemId: t.item.id });
    const at = "2026-11-20T00:00:00.000Z";
    await recordPoints(t.app, m.id, [{ value: 30, at }]);
    await recordPoints(t.app, m.id, [{ value: 30, at }]);
    expect(await all(t.app.db, "select 1 from item_changes where origin='metric'")).toHaveLength(1);
    expect(await all(t.app.db, "select 1 from item_events where item_id=? and text like '指标变化%'", t.item.id)).toHaveLength(1);
    await run(t.app.db, "insert into item_changes(id,item_id,at,type,summary,refs,run_id,updated_at,origin) values('ic_old',?,?,'info','以前记的','[]','',?,'problem')", t.item.id, at, at);
    expect((await lineTimeline(t.app, t.line.id)).map((c) => c.id)).toContain("ic_old");
    expect((await lineTimeline(t.app, t.line.id)).find((c) => c.id === "ic_old")).not.toHaveProperty("sourceKey");
  });

  it("宿主自己的事件只按自己的键认：同一段证据的两次阶段变化是两条", async () => {
    const t = await setup();
    const ref = await t.say("验证通过");
    await recordChange(t.app, { itemId: t.item.id, type: "stage", summary: "「验证」做完", refs: [ref], origin: "flow", source: "stage:verify:done@1" });
    await recordChange(t.app, { itemId: t.item.id, type: "stage", summary: "「验证」要复核", refs: [ref], origin: "flow", source: "stage:verify:stale@2" });
    await recordChange(t.app, { itemId: t.item.id, type: "stage", summary: "「验证」做完", refs: [ref], origin: "flow", source: "stage:verify:done@1" });
    expect(await rows(t.app, t.item.id)).toHaveLength(2);
  });
});
