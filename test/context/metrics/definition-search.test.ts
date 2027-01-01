import { afterEach, describe, expect, it } from "vitest";
import "../../../src/main.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { reconcileRows } from "../../../src/context/search/rows/store.ts";
import { search, type SearchOptions } from "../../../src/context/search/search.ts";
import { embedPending, embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { moveSource } from "../../../src/context/sources/intake/archive.ts";
import { insertEntry } from "../../../src/context/sources/shared/entries.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { hitFilter, setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { enableDefinitions, testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(() => { syncModules({}); resetEmbedder(); for (const app of apps.splice(0)) app.db.close(); });
async function library() {
  const app = await testApp();
  apps.push(app);
  app.config.rerank.enabled = false;
  await createSpace(app, { id: "team", name: "项目甲", kind: "project" });
  await createSpace(app, { id: "other", name: "项目乙", kind: "project" });
  await enableDefinitions(app, "team", "other");
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "team", "lin", "reader");
  const add = (name: string, text: string, spaceId = "team") => upsertSource(app, { spaceId, kind: "work", uri: `work/数据/口径/系统/${name}.md`, title: name, text });
  const hits = (q: string, more: Partial<SearchOptions> = {}) => search(app, q, { userId: "owner", ...more });
  const ids = async (q: string, more: Partial<SearchOptions> = {}) => (await hits(q, more)).map(h => h.sourceId);
  return { app, add, hits, ids };
}
const table = (name: string, o: { alias?: string; fields?: string[][]; more?: string } = {}) => [`# ${name}`, "- 系统：数仓", "- 种类：表", ...(o.alias ? [`- 别名：${o.alias}`] : []),
  ...(o.fields ? ["## 字段和取值", "| 字段 | 含义 | 适用场景 |", "| --- | --- | --- |", ...o.fields.map(f => `| ${f.join(" | ")} |`)] : []), ...(o.more ? [o.more] : [])].join("\n");

describe("口径进同一次搜索", () => {
  it("表名、别名、字段名原样出现在问题里就找得到，正式叫这个名字的排第一，一份只占一条", async () => {
    const { app, add, hits, ids } = await library();
    const sample = "~~~\n| sample_id | 样例 |\n~~~";
    const orders = await add("shop.orders", table("shop.orders", { alias: "交易明细", fields: [["paid_time", "回执时间", ""]], more: sample }));
    const demo = await add("demo.orders", table("demo.orders", { alias: "shop.orders", fields: [["paid_time", "入账时间", ""]] }));
    await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:1", title: "说明", text: "查 shop.orders 之前先看权限。" });
    const [first, ...rest] = await hits("怎么读 SHOP . orders 的数据");
    expect(first).toMatchObject({ type: "chunk", sourceId: orders.id, via: expect.arrayContaining(["按原名", "口径"]) });
    expect(first.via).not.toContain("全文");
    expect(rest.filter(h => h.sourceId === orders.id)).toEqual([]);
    const named = async (q: string) => (await hits(q, { only: ["definitions"] })).filter(h => h.via.includes("按原名"));
    expect((await named("orders")).map(h => h.sourceId).sort()).toEqual([orders.id, demo.id].sort());
    expect(await named("shop.orders_archive")).toEqual([]);
    expect((await named("交易明细在哪")).map(h => h.sourceId)).toEqual([orders.id]);
    const field = await named("paid_time 是什么时间");
    expect(field.map(h => h.sourceId).sort()).toEqual([orders.id, demo.id].sort());
    expect(field.every(h => h.lineStart! <= 8 && h.lineEnd! >= 8 && h.snippet.includes("paid_time"))).toBe(true);
    // 代码示例里的不当作字段。
    expect(await named("sample_id")).toEqual([]);
    expect(await ids("sample_id", { only: ["definitions"] })).toEqual([orders.id]);
  });

  it("查材料时口径也在内，点名只给口径。不查、关掉这一类时，凭片段也找不到它", async () => {
    const { app, add, ids } = await library();
    const def = await add("退款单数", "# 退款单数\n- 种类：指标\n- 别名：退单量\n\n按退款单号去重。");
    const doc = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:1", title: "说明", text: "按退款单号去重以后再看。" });
    const both = [def.id, doc.id].sort();
    expect((await ids("退款单号去重")).sort()).toEqual(both);
    expect((await ids("退款单号去重", { only: ["sources"] })).sort()).toEqual(both);
    for (const only of [["definitions"], ["work"]]) expect(await ids("退款单号去重", { only })).toEqual([def.id]);
    for (const more of [{ only: ["doc"] }, { kinds: { definitions: false } }, { kinds: { work: false } }] as Partial<SearchOptions>[])
      expect(await ids("退款单号去重", more)).toEqual([doc.id]);
    // 大类不查、口径照查。
    expect(await ids("退款单号去重", { kinds: { work: false, definitions: { weight: 1 } }, only: ["work"] })).toEqual([def.id]);
    syncModules({ context: { disabled: ["definitions"] } });
    expect(await ids("退款单号去重")).toEqual([doc.id]);
    expect(await ids("退单量")).toEqual([]);
  });

  it("没发布、又不在收口径的空间里，就是一份普通的工作文件：正文搜得到，不按名字和问法指过去", async () => {
    const { app, add, hits, ids } = await library();
    const draft = await add("退单", "# 退单\n- 别名：legacy_refund\n## 问法\n- 上周退了多少单\n\n按退款单号去重。", "personal");
    const [hit] = await hits("legacy_refund 按退款单号去重");
    expect(hit).toMatchObject({ sourceId: draft.id });
    expect(hit.via).not.toContain("按原名");
    expect(hit.matchedAsk).toBeUndefined();
    expect(await ids("legacy_refund", { only: ["definitions"] })).toEqual([]);
    await enableDefinitions(app, "personal");
    expect(await ids("legacy_refund", { only: ["definitions"] })).toEqual([draft.id]);
  });

  it("改写、换空间、撤权、设成仅私下、删掉以后，按旧的名字和正文都搜不到", async () => {
    const { app, hits, ids } = await library();
    const input = { spaceId: "team", path: "数据/口径/示例/入账.md", text: "# 入账\n- 别名：daily_payment\n\n按支付日统计。" };
    const first = await writeWorkFile(app, input);
    expect(await ids("daily_payment", { only: ["definitions"] })).toEqual([first.id]);
    await writeWorkFile(app, { ...input, text: "# 入账\n- 别名：arrived_payment\n\n按到账日统计。", base: first.revision });
    expect(await ids("daily_payment")).toEqual([]);
    expect(await ids("支付日统计")).not.toContain("x");
    expect((await hits("arrived_payment"))[0]).toMatchObject({ sourceId: first.id, via: expect.arrayContaining(["按原名"]) });
    expect(await ids("arrived_payment", { userId: "lin" })).toEqual([first.id]);
    await moveSource(app, first.id, "other", "换个空间");
    expect(await ids("arrived_payment", { spaces: ["team"] })).toEqual([]);
    expect(await ids("arrived_payment", { spaces: ["other"] })).toEqual([first.id]);
    expect(await ids("arrived_payment", { readers: ["owner", "lin"] })).toEqual([]);
    await moveSource(app, first.id, "team", "换回来");
    await setVisibility(app, first.id, "restricted", []);
    expect((await hits("arrived_payment", { visible: await hitFilter(app, "lin"), userId: "lin" }))).toEqual([]);
    await run(app.db, "update sources set visibility='private' where id=?", first.id);
    expect(await ids("arrived_payment", { only: ["definitions"] })).toEqual([]);
    await setVisibility(app, first.id, "space", []);
    expect(await ids("arrived_payment")).toEqual([first.id]);
    await deleteSource(app, first.id);
    expect(await ids("arrived_payment")).toEqual([]);
    expect(await all(app.db, "select id from search_rows where item=?", first.id)).toEqual([]);
    expect(await reconcileRows(app)).toBe(0);
  });

  it("别人看不到的那份同名口径，不影响看得到的那份排在哪", async () => {
    const { app, add, hits } = await library();
    const open = await add("入账", "# 入账\n- 别名：daily_payment\n\n按支付日统计。");
    const before = await hits("daily_payment", { userId: "lin", readers: ["lin"] });
    for (const n of [1, 2, 3]) {
      const s = await add(`入账${n}`, `# 入账${n}\n- 别名：daily_payment`);
      await setVisibility(app, s.id, "restricted", []);
    }
    const after = await hits("daily_payment", { userId: "lin", readers: ["lin"] });
    expect(after.map(h => h.sourceId)).toEqual([open.id]);
    expect(after[0].via).toContain("按原名");
    expect(before[0].score).toBeGreaterThanOrEqual(after[0].score);
  });

  it("按问法和适用场景找到时写明是哪句问法，有没定下来的地方时先提醒一句，摘录里不带引用的编号", async () => {
    const { app, add, hits } = await library();
    const ask = "怎么核实退款到账了";
    const def = await add("结算结果", `# 结算结果\n- 种类：指标\n## 问法\n- ${ask}\n## 用途和适用场景\n核对未结清订单[样例](src:restricted#L1-L9)\n## 待确认\n- 截止时点`);
    const [hit] = await hits(ask, { only: ["definitions"] });
    expect(hit).toMatchObject({ sourceId: def.id, matchedAsk: ask, notes: ["有易混条件或待确认项"] });
    const [use] = await hits("核对未结清订单", { only: ["definitions"] });
    expect(use.sourceId).toBe(def.id);
    expect(JSON.stringify(use)).not.toContain("restricted");
    // 问法可能就出自有疑点的那几行，整份不再指过去。
    await run(app.db, "update sources set meta=? where id=?", JSON.stringify({ guard: { flags: [{ lineStart: 4, lineEnd: 4 }] } }), def.id);
    expect(await hits(ask, { only: ["definitions"] })).toEqual([]);
    await run(app.db, "update sources set meta='{}', attention='ignore' where id=?", def.id);
    expect(await hits(ask)).toEqual([]);
  });

  it("几张表都有的字段带不偏：几张都在，点名的表排第一", async () => {
    const { add, hits, ids } = await library();
    const of = (name: string, field: string, use: string) => add(name, table(name, { fields: [[field, "交易编号", use]] }));
    const orders = await of("sales.orders", "order_id", "按收货地区统计交易额");
    const settlements = await of("sales.settlements", "order_id", "按月统计分成");
    const delivery = await of("sales.delivery", "external_id", "检查签收延迟和补发情况");
    const query = "拿 order_id 核对这批快递有没有签收延迟";
    expect((await ids(query)).sort()).toEqual([orders.id, settlements.id, delivery.id].sort());
    expect((await hits(`sales.orders ${query}`))[0].sourceId).toBe(orders.id);
  });

  it("按意思找到的口径不再当片段收一遍，给的仍是那一段", async () => {
    const { app, add, hits } = await library();
    app.config.embeddings.provider = "local";
    setEmbedderForTests({ id: "test:definitions", embed: async (texts: string[]) => texts.map(t => new Float32Array(/退款|退货/.test(t) ? [1, 0] : [0, 1])) });
    const def = await add("退款单数", "# 退款单数\n- 种类：指标\n\n按退款单号去重。");
    const doc = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:1", title: "说明", text: "退款要先核对。" });
    while (await embedPending(app)) { /* 一批一批 */ }
    // 行还没有向量时，照旧凭片段找到。
    const before = await hits("退货有几笔");
    expect(before.find(h => h.sourceId === def.id)?.via).toEqual(["语义"]);
    while (await embedPendingRows(app)) { /* 一批一批 */ }
    const after = await hits("退货有几笔"), found = after.filter(h => h.sourceId === def.id);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ via: ["口径语义"], sourceKind: "work", lineStart: 1 });
    expect(after.find(h => h.sourceId === doc.id)?.via).toEqual(["语义"]);
  });

  it("分享到别的空间的口径，凭它的内容照样找得到，给的是分享条目", async () => {
    const { app, add, hits } = await library();
    await createUser(app, { id: "wang", name: "小王" });
    await addMember(app, "team", "wang", "editor");
    const def = await add("退款单数", "# 退款单数\n- 种类：指标\n- 别名：退单量\n\n按退款单号去重。");
    const entry = await insertEntry(app, { spaceId: "other", sourceId: def.id, proposalId: null, createdBy: "wang" });
    const found = await hits("退款单号去重", { spaces: ["other"], entries: true, visible: await hitFilter(app, "owner") });
    expect(found.map(h => [h.sourceId, h.spaceId])).toEqual([[entry.id, "other"]]);
  });
});
