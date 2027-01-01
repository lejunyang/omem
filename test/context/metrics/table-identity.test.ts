import { afterEach, beforeEach, expect, it } from "vitest";
import Fastify from "fastify";
import { enableDefinitions, testApp } from "../../helpers.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { sourceText, upsertSource } from "../../../src/context/sources/store.ts";
import { moveWorkFile, workBase, writeWorkFile } from "../../../src/context/sources/work.ts";
import { definitionsNamed, findDefinition, listDefinitions, matchingDefinitions, parseDefinition } from "../../../src/context/metrics/definitions.ts";
import { registerMetricRoutes } from "../../../src/context/metrics/module/routes.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const spaceId = "shop", folder = "数据/口径/数仓/";
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: spaceId, name: "店铺" });
  await createSpace(app, { id: "branch", name: "分店" });
  await enableDefinitions(app, spaceId, "branch");
  await createUser(app, { id: "reader", name: "小林" });
  await addMember(app, spaceId, "reader", "reader");
});
afterEach(() => app.db.close());
const entry = (name: string) => `# 订单\n- 种类：表\n- 完整表名：${name}\n- 别名：下单记录`;
const write = (file: string, text: string, space = spaceId) =>
  writeWorkFile(app, { spaceId: space, path: folder + file + ".md", text });
const legacy = (file: string, text: string) => upsertSource(app, {
  spaceId, kind: "work", title: file, uri: "work/" + folder + file + ".md", mime: "text/markdown", text,
});
const find = (term: string) => findDefinition(app, [spaceId], term, "reader");

it("按空间和完整名识别，别名和短名只能找到候选，长名不会变成其他表的短名", async () => {
  const sales = await write("在售", entry("sales.orders"));
  expect(await find("orders")).toBeNull();
  expect(await find("下单记录")).toBeNull();
  const archive = await write("历史", entry("archive.orders") + "、sales.orders");
  await write("在售", entry("sales.orders"), "branch");
  expect((await find("`Sales` . `Orders`"))?.id).toBe(sales.id);
  expect((await find("ARCHIVE.ORDERS"))?.id).toBe(archive.id);
  expect(await findDefinition(app, null, "sales.orders", "owner")).toBeNull();
  expect((await findDefinition(app, null, "sales.orders", "reader"))?.id).toBe(sales.id);
  for (const name of ["orders", "下单记录", "订单"]) {
    expect((await matchingDefinitions(app, spaceId, [name], "reader")).map(d => d.id).sort()).toEqual([sales.id, archive.id].sort());
    expect(await find(name)).toBeNull();
  }
  expect((await definitionsNamed(app, spaceId, "请看 `SALES`.`orders` 的字段", "reader")).map(d => d.id)).toEqual([sales.id]);
  expect(await definitionsNamed(app, spaceId, "store.orders 和 other_orders_v2", "reader")).toHaveLength(0);
  expect((await listDefinitions(app, [spaceId], "reader")).map(d => d.nameIssues)).toEqual([["shared"], ["shared"]]);
  await expect(write("重名", entry('"Sales"."Orders"'))).rejects.toThrow(/在售\.md/);
  const path = folder + "在售.md";
  await expect(writeWorkFile(app, { spaceId, path, base: await workBase(app, spaceId, path), text: entry("wrong.orders") })).rejects.toThrow("原条目的完整表名不同");
  expect(await sourceText(app, sales.id)).toBe(entry("sales.orders"));
});

it("没有确证的旧稿保留原件和引用，可逐项补名，新增不能猜", async () => {
  const short = "# orders\n- 种类：表\n- 别名：sales.orders";
  const old = await legacy("旧表", short);
  const many = await legacy("多表", entry("sales.orders") + "\n- 表名：billing.orders");
  const list = await listDefinitions(app, [spaceId], "reader");
  expect(list.find(d => d.id === old.id)?.nameIssues).toContain("short");
  expect(list.find(d => d.id === many.id)?.nameIssues).toContain("multiple");
  expect(await find("sales.orders")).toBeNull();
  for (const invalid of [short, entry("orders"), entry("sales.ord ers"), entry("sales.orders、billing.orders")])
    await expect(write("新表", invalid)).rejects.toThrow("完整表名");
  const path = folder + "旧表.md";
  const update = async (text: string) => writeWorkFile(app, { path, spaceId, base: await workBase(app, spaceId, path), text });
  expect((await update(short + "\n## 字段\n表名：example.other")).id).toBe(old.id);
  expect((await update(entry("sales.orders"))).id).toBe(old.id);
  expect((await find("sales.orders"))?.id).toBe(old.id);
  const dupe = await legacy("重复", entry("sales.orders"));
  expect((await listDefinitions(app, [spaceId], "reader")).filter(d => d.nameIssues.includes("duplicate")).map(d => d.id).sort()).toEqual([old.id, dupe.id].sort());
  expect(await find("sales.orders")).toBeNull();
});

it("受限表不影响可见候选和提示，重名写入只给出不含原引用的错误", async () => {
  const a = await write("在售", entry("sales.orders"));
  const b = await write("保密", entry("archive.orders"));
  await setVisibility(app, b.id, "restricted", []);
  expect(await find("archive.orders")).toBeNull();
  await expect(write("重复", entry("archive.orders"))).rejects.toThrow(/^已有受限条目。请让有权核实的维护者处理$/);
  const server = Fastify();
  registerMetricRoutes(server, app, () => "reader");
  try {
    const response = await server.inject({ method: "GET", url: "/api/metrics/files" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([expect.objectContaining({ id: a.id, tableName: "sales.orders", aliases: ["下单记录"], nameIssues: [] })]);
    expect(response.body).not.toContain(b.id);
  } finally { await server.close(); }
});

it("整理路径不能绕过完整表名查重，同一空间移动原件保留引用", async () => {
  const a = await write("在售", entry("sales.orders"));
  const b = await write("异地", entry("sales.orders"), "branch");
  await expect(moveWorkFile(app, b.id, spaceId, "归档")).rejects.toThrow("已经有口径条目");
  const moved = await moveWorkFile(app, a.id, spaceId, "归档", "manual", folder + "新目录/订单.md");
  expect((await find("sales.orders"))?.id).toBe(moved.id);
  const note = await writeWorkFile(app, { spaceId, path: "笔记.md", text: "# orders\n- 种类：表" });
  await expect(moveWorkFile(app, note.id, spaceId, "转口径", "manual", folder + "未核实.md")).rejects.toThrow("完整表名");
});

it("保留多段限定名，不把版本号和非表的字段说明认作表", () => {
  expect(parseDefinition(folder + "表.md", "# catalog.sales.Orders\n- 种类：表").table?.name).toBe("catalog.sales.orders");
  expect(parseDefinition(folder + "v1.2.md", "# v1.2").table).toBeUndefined();
  expect(parseDefinition(folder + "sales.orders.md", "# sales.orders\n- 种类：事件\n- 表名：archive.orders").table).toBeUndefined();
});

it("盘点只返回有权看的条目和少量示例，隐去其他出处和链接，标错后不再展示正文预览", async () => {
  const id = (await legacy("最初的订单", [entry("sales.orders"), "## 问法",
    "- 昨天到账多少？[另一个标题](src:other#L2-L3)", "- 用哪个日期？ run:hidden",
    "## 用途和适用场景", "按天核对入账", "## 字段和取值", "- paid_at：到账日",
    "## 依据", "- src:other#L2-L3",
  ].join("\n"))).id;
  await write("其他店订单", entry("sales.orders"), "branch");
  const secret = await legacy("隐藏", "# 另一种统计\n## 问法\n- 哪位员工发起？");
  await setVisibility(app, secret.id, "restricted", []);
  const server = Fastify();
  registerMetricRoutes(server, app, () => "reader");
  try {
    const response = await server.inject({ method: "GET", url: "/api/metrics/files" });
    expect(response.statusCode).toBe(200);
    expect((await server.inject({ method: "GET", url: "/api/metrics/files?space=branch" })).json()).toEqual([]);
    expect((await server.inject({ method: "GET", url: "/api/metrics/files?space=shop" })).json()).toEqual(response.json());
    const [record] = response.json();
    expect(record).toMatchObject({ id, layout: { fields: 1, questions: 2, uses: 1, anchored: 1, gaps: [] } });
    expect(record.layout.examples[0]).toContain("昨天到账多少");
    expect(response.body).not.toMatch(/另一个标题|other#|run:hidden|员工发起/);
    const { addSourceNote } = await import("../../../src/context/sources/intake/attention.ts");
    await addSourceNote(app, { sourceId: id, lineStart: 6, kind: "wrong", note: "日期不准确", by: "owner" });
    const after = await server.inject({ method: "GET", url: "/api/metrics/files" });
    expect(after.json()[0].layout).toBeNull();
    expect(after.body).not.toContain("昨天到账多少");
  } finally { await server.close(); }
});

it("种类附带粒度、来源或句号仍按完整表名核对，接口、报表和别名不转成表", () => {
  const file = folder + "sales.orders.md";
  for (const kind of ["数据表（按日汇总）", "表 (每日快照)", "表。", "SQL 表", "table (daily)", "表 / 日快照", "数据表／订单明细"]) {
    const text = `# sales.orders\n- 种类：${kind}`;
    expect(parseDefinition(file, text).table).toMatchObject({ name: "sales.orders", multiple: false });
    expect(parseDefinition(file, text + "\n- 表名：archive.orders").table).toMatchObject({ name: null, multiple: true });
  }
  for (const kind of ["接口（表）", "报表", "列表", "表与指标", "数据库表组", "接口", "接口 / 表", "报表 / 明细", "指标 / 表 / 事件"]) {
    expect(parseDefinition(file, `# sales.orders\n- 种类：${kind}`).table).toBeUndefined();
  }
  expect(parseDefinition(folder + "订单.md", "# 订单\n- 种类：表（日快照）\n- 别名：sales.orders").table?.name).toBeNull();
  expect(parseDefinition(file, "# 订单\n- 种类：表 / 日快照\n- 别名：sales.orders").table).toBeUndefined();
  expect(parseDefinition(file, "# archive.orders\n- 种类：表 / 日快照").table).toBeUndefined();
});
