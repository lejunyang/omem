import { afterEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { listSources, upsertSource } from "../../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { listSections, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";
import { definitionTag, wikiDocument, wikiRecords } from "../../../../src/context/wiki/records/catalog.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { findObjects } from "../../../../src/context/search/objects/lookup.ts";
import { rank } from "../../../../src/context/search/objects/rank.ts";
import { catalog } from "../../../../src/context/search/objects/catalog.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
afterEach(() => {
  syncModules({});
  for (const app of apps.splice(0)) { closeReadProcess(app); app.db.close(); }
});
async function library() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await enableDefinitions(app, "team");
  await createUser(app, { id: "lin", name: "小林", email: "lin@example.com" });
  await addMember(app, "team", "lin", "reader");
  const audience = { app, readers: ["owner", "lin"], spaces: ["team"] };
  const add = (name: string, text: string) => upsertSource(app, {
    spaceId: "team", kind: "work", uri: "work/数据/口径/系统/" + name + ".md", title: name, text,
  });
  return { app, audience, add };
}

it("个人空间按栏目收录口径，关闭后保留已发布的正文和检索入口，未接管的旧稿留在材料里", async () => {
  const app = await testApp();
  apps.push(app);
  const spaceId = "personal", userId = "owner";
  const files = async () => (await listSources(app, { spaceId, userId, browse: true, kind: "work" })).sources.map(s => s.id);
  const lookup = async (query: string) => (await findObjects({ app, readers: [userId], spaces: [spaceId] },
    { query, mode: "definitions" })).entries.map(r => r.id);
  const records = async () => (await wikiRecords(app, userId, spaceId)).filter(r => r.kind === "definitions").map(r => r.sourceId);
  const draft = await upsertSource(app, { spaceId, kind: "work", uri: "work/数据/口径/示例/退单.md", title: "退单", text: "# 退单\n- 别名：legacy_refund" });
  const input = { spaceId, path: "数据/口径/示例/入账.md", text: "# 入账\n- 别名：daily_payment\n\n按支付日统计。" };
  await expect(writeWorkFile(app, input)).rejects.toThrow(/栏目/);
  expect(await records()).toEqual([]);
  expect(await lookup("legacy_refund")).toEqual([]);
  expect(await files()).toEqual([draft.id]);

  await enableDefinitions(app, spaceId);
  const first = await writeWorkFile(app, input);
  const open = () => wikiDocument(app, userId, spaceId, "definitions", definitionTag(spaceId, first.id));
  expect((await open()).body).toBe(input.text);
  expect(await lookup("daily_payment")).toEqual([first.id]);
  expect(await lookup("legacy_refund")).toEqual([draft.id]);
  expect(await files()).toEqual([draft.id]);
  const corrected = input.text.replace("支付日", "到账日");
  const updated = await writeWorkFile(app, { ...input, text: corrected, base: first.revision });
  expect(updated.id).toBe(first.id);
  expect((await open()).body).toBe(corrected);

  const section = listSections(app, spaceId).find(s => s.definitions)!;
  await saveSection(app, spaceId, section.id, { definitions: false }, userId, sectionBase(section));
  await expect(writeWorkFile(app, { ...input, base: updated.revision })).rejects.toThrow(/栏目/);
  await expect(writeWorkFile(app, { spaceId, path: "数据/口径/示例/手续费.md", text: "# 手续费" })).rejects.toThrow(/栏目/);
  expect((await open()).body).toBe(corrected);
  expect(await records()).toEqual([first.id]);
  expect(await lookup("daily_payment")).toEqual([first.id]);
  expect(await lookup("legacy_refund")).toEqual([]);
  expect(await files()).toEqual([draft.id]);
});

it("精确对象按完整表名，短名或字段给候选，别名和限定名不串表，代码示例不当声明", async () => {
  const { add, audience } = await library();
  const file = (name: string, alias: string) => `# ${name}
种类：表
别名：${alias}
## 字段
| 字段 | 含义 |
| --- | --- |
| paid_time | 回执时间 |
~~~
| sample_id | 样例 |
~~~`;
  const a = await add("shop.orders", file("shop.orders", "交易明细"));
  const b = await add("demo.orders", file("demo.orders", "shop.orders"));
  const look = async (query: string) => (await findObjects(audience, { query, mode: "exact" })).entries;
  expect(await look('read "SHOP" . orders')).toMatchObject([{ id: a.id, matched: "table" }]);
  expect(await look("orders")).toHaveLength(2);
  expect(await look("shop.orders_archive")).toHaveLength(0);
  expect(await look("交易明细")).toMatchObject([{ id: a.id, matched: "alias" }]);
  expect((await look("paid_time")).map(x => x.id).sort()).toEqual([a.id, b.id].sort());
  expect(await look("sample_id")).toHaveLength(0);
  expect(await look(`src:${b.id}#L7-L7`)).toMatchObject([{ id: b.id, matched: "reference", from: 7, to: 7 }]);
  expect(await look(`src:${b.id}#L999-L999`)).toEqual([]);
  expect((await findObjects({ ...audience, spaces: [] }, { query: "orders", mode: "exact" })).entries).toEqual([]);
});

it("从非表口径问法和用途找入口，重复问法不加分，提示保留待核实标记，引用地址不跟着摘要泄出", async () => {
  const { app, add, audience } = await library();
  const ask = "怎么核实退款到账了";
  const name = "结算结果";
  const body = `# ${name}
种类：指标
## 问法
- ${ask}
## 用途和适用场景
核对未结清订单[样例](src:restricted#L1-L9)
## 待确认
- 截止时点`;
  const a = await add(name, body);
  const get = async () => rank(ask, await catalog(audience, "all"), true)[0].score;
  const score = await get();
  await add(name, body.replace(ask, [ask, ask, ask].join("\n- ")));
  expect(await get()).toBe(score);
  expect((await findObjects(audience, { query: ask, mode: "exact" })).entries).toHaveLength(0);
  const found = await findObjects(audience, { query: ask, mode: "usage" });
  expect(found.entries).toMatchObject([{ id: a.id, matched: "question", from: 4, conflict: true }]);
  const query = "核对未结清订单";
  const use = await findObjects(audience, { query, mode: "usage" });
  expect(use.entries[0]).toMatchObject({ matched: "usage" });
  expect(JSON.stringify(use)).not.toContain("restricted");
  await run(app.db, "update sources set attention='ignore' where id=?", a.id);
  expect((await findObjects(audience, { query: `src:${a.id}`, mode: "exact" })).entries).toEqual([]);
  await run(app.db, "update sources set attention=null, meta=? where id=?", JSON.stringify({ guard: { flags: [{ lineStart: 4, lineEnd: 4 }] } }), a.id);
  expect((await findObjects(audience, { query: ask, mode: "usage" })).entries).toEqual([]);
});

it("分三页查全可读候选，撤权、改稿或改条件后旧游标失效，关闭种类和双读者不会保留旧名称", async () => {
  const { app, add, audience } = await library();
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await add("进度" + i, `# 进度${i}\n别名：核对结果`)).id);
  const q = { query: "核对结果", mode: "exact", limit: 3 } as const;
  const first = await findObjects(audience, q);
  const next = await findObjects(audience, { ...q, cursor: first.next });
  const end = await findObjects(audience, { ...q, cursor: next.next });
  expect(end.next).toBeUndefined();
  expect([...first.entries, ...next.entries, ...end.entries].map(e => e.id).sort()).toEqual([...ids].sort());
  const resume = () => findObjects(audience, { ...q, cursor: first.next });
  await expect(findObjects(audience, { ...q, query: "进度", cursor: first.next })).rejects.toMatchObject({ status: 409 });
  await setVisibility(app, ids[0], "restricted", []);
  await expect(resume()).rejects.toMatchObject({ status: 409 });
  expect((await findObjects(audience, { ...q, limit: 12 })).entries).toHaveLength(6);
  await setVisibility(app, ids[0], "space", []);
  await add("进度4", "# 进度4\n别名：核对结果\n## 新说明\n适用今年");
  await expect(resume()).rejects.toMatchObject({ status: 409 });
  syncModules({ context: { disabled: ["definitions"] } });
  expect((await findObjects(audience, q)).entries).toEqual([]);
  expect((await findObjects(audience, { ...q, query: `src:${ids[2]}` })).entries).toEqual([]);
});

it("只沿实际发布的 Wiki 引用走一层，名次去重，撤权、变更、停用或限定页面都不能回读原文", async () => {
  const { app, audience } = await library();
  const original = { spaceId: "team", kind: "note" as const, uri: "receipt.md", title: "核实结果", text: "本期回执\n实收金额" };
  const a = await upsertSource(app, original);
  const page = async (slug: string) => writePage(app, "team", slug, {
    meta: { title: "结算核查" }, body: `[依据](src:${a.id}#L2-L2)`,
  }, { commit: false });
  await page("cases/first");
  await page("cases/second");
  const q = { query: "[[cases/first]] 和 [[cases/second]]", mode: "relations" } as const;
  expect((await findObjects(audience, { ...q, query: "结算核查" })).related).toHaveLength(0);
  const r = await findObjects(audience, q);
  expect(r.entries).toHaveLength(2);
  expect(r.related).toMatchObject([{ id: a.id, from: 2, to: 2 }]);
  expect((await findObjects(audience, { ...q, scope: "pages" })).related).toHaveLength(0);
  expect((await findObjects(audience, { ...q, mode: "usage" })).related).toHaveLength(0);
  await setVisibility(app, a.id, "restricted", []);
  expect((await findObjects(audience, q)).related).toHaveLength(0);
  await setVisibility(app, a.id, "space", []);
  await upsertSource(app, { ...original, text: "本期回执\n另一笔金额" });
  expect((await findObjects(audience, q)).related).toHaveLength(0);
  syncModules({ context: { disabled: ["cases"] } });
  expect(await findObjects(audience, q)).toEqual({ entries: [], related: [] });
});

it("工具只有点选对象入口时才附加，不改限定检索或原文次序，续查须保持原条件", async () => {
  const { app, add } = await library();
  for (let i = 0; i < 4; i++) await add("退款单" + i, "# 退款单" + i + "\n别名：退单结果");
  const ctx = { app, userId: "lin", actor: "agent" as const, tools: null, spaceId: "team", spaces: ["team"], runId: null };
  const look = (o: Record<string, unknown>) => callTool(ctx, "search", { query: "退单结果", ...o });
  const plain = await look({});
  expect(plain.isError, plain.text).toBe(false);
  expect(plain.text).not.toContain("对象入口");
  const more = await look({ objects: "exact" });
  expect(more.text).toContain("对象入口");
  expect(more.text.endsWith(plain.text)).toBe(true);
  const cursor = more.text.match(/object_cursor=(\S+)/)?.[1];
  expect(cursor).toBeTruthy();
  expect((await look({ objects: "exact", object_cursor: cursor })).text).not.toContain("object_cursor");
  expect((await look({ query: "另一组", objects: "exact", object_cursor: cursor })).isError).toBe(true);
  for (const restricted of [{ scope: "memories" }, { source_kind: "code" }, { scope: "requirements" }])
    expect((await look({ objects: "usage", ...restricted })).text).not.toContain("对象入口");
});

it("原文中的配置说明只能作线索，命中场景问法和限制时分别指向那一行", async () => {
  const { audience, add } = await library();
  const body = ["# 工单出款", "- 种类：指标", "## 字段和取值", "| 配置 | 含义 |", "|---|---|", "| 汇总 | 复核跨月补记 |",
    "## 适用场景", "| 场景 | 常见问法 | 易混口径 |", "|---|---|---|",
    "| 核对出款 | 哪些退款还在排队？ | 不能作为实际到账时刻 |"].join("\n");
  const { id } = await add("出款", body);
  const first = async (query: string) => (await findObjects(audience, { query, mode: "usage" })).entries[0];
  expect(await first("复核跨月补记")).toMatchObject({ id, matched: "note", from: 6, to: 6 });
  expect((await findObjects(audience, { query: "汇总", mode: "exact" })).entries).toEqual([]);
  expect(await first("哪些退款还在排队？")).toMatchObject({ id, matched: "question", from: 10 });
  expect(await first("实际到账时刻")).toMatchObject({ id, matched: "warning", conflict: true, from: 10 });
});

it("只给明确要找的种类排入口，Wiki 包括案例。游标、原件和显式范围不串用", async () => {
  const { app, audience, add } = await library();
  const query = "季度结算核实";
  const first = await add("结算对象", "# 汇总表\n种类：指标\n## 问法\n- 季度结算核实");
  const notes = await upsertSource(app, { spaceId: "team", kind: "note", uri: "report", title: query, text: "原样本" });
  for (const i of [1, 2, 3, 4]) await writePage(app, "team", "cases/pay-" + i, {
    meta: { title: query + i, kind: "case", asks: [query] }, body: `[样本](src:${notes.id}#L1-L1)`,
  }, { commit: false });
  const pages = await findObjects(audience, { query, mode: "wiki" });
  expect(pages.entries).toHaveLength(3);
  expect(pages.entries.every(m => m.type === "case")).toBe(true);
  expect(pages.next).toBeTruthy();
  const defs = await findObjects(audience, { query, mode: "definitions" });
  expect(defs.entries).toMatchObject([{ id: first.id, type: "definition", matched: "question" }]);
  await expect(findObjects(audience, { query, mode: "definitions", cursor: pages.next })).rejects.toMatchObject({ status: 409 });
  expect((await findObjects(audience, { query, mode: "definitions", scope: "pages" })).entries).toEqual([]);
  expect((await findObjects(audience, { query, mode: "wiki", scope: "sources" })).entries).toEqual([]);
  for (const mode of ["definitions", "products", "wiki"] as const)
    expect((await findObjects(audience, { query: "src:" + notes.id, mode })).entries).toEqual([]);
  expect((await findObjects(audience, { query: "src:" + first.id, mode: "definitions" })).entries).toMatchObject([{ id: first.id, type: "definition" }]);
  syncModules({ context: { disabled: ["cases", "definitions"] } });
  expect((await findObjects(audience, { query, mode: "definitions" })).entries).toEqual([]);
  expect((await findObjects(audience, { query, mode: "wiki" })).entries).toEqual([]);
});

it("问法带多张表共用的关联键时，优先定位业务用途，明确点名表或字段时保留精确候选", async () => {
  const { add, audience } = await library();
  const table = (name: string, field: string, use: string) => `# sales.${name}
种类：表（日快照）
## 字段和取值
| 字段 | 含义 | 适用场景 |
|---|---|---|
| ${field} | 交易编号 | ${use} |`;
  const a = await add("orders", table("orders", "order_id", "按收货地区统计交易额"));
  await add("settlements", table("settlements", "order_id", "按月统计分成"));
  const b = await add("delivery", table("delivery", "external_id", "检查签收延迟和补发情况"));
  const query = "拿 order_id 核对这批快递有没有签收延迟";
  const find = async (q: string, mode: "definitions" | "exact" = "definitions") =>
    (await findObjects(audience, { query: q, mode })).entries;
  expect((await find(query))[0]).toMatchObject({ id: b.id, matched: "usage", from: 6 });
  expect((await find("sales.orders " + query))[0]).toMatchObject({ id: a.id, matched: "table" });
  for (const hits of [await find(query, "exact"), await find("order_id")]) {
    expect(hits.filter(h => h.matched === "column")).toHaveLength(2);
    expect(hits[0].matched).toBe("column");
  }
  const both = await add("courier", table("courier", "order_id", "按网点复核签收延迟"));
  const hits = await find(query);
  expect(hits.slice(0, 2).map(x => x.id).sort()).toEqual([b.id, both.id].sort());
  expect(hits.find(x => x.id === both.id)).toMatchObject({ matched: "usage", from: 6 });
});
