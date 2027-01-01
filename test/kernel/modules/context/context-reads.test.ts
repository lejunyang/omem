import { afterEach, beforeEach, expect, it } from "vitest";
import { enableDefinitions, testApp } from "../../../helpers.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../../src/core/users.ts";
import { run } from "../../../../src/core/db.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { objectCatalog, readObjects, type ObjectScope } from "../../../../src/kernel/modules/context-reads.ts";
import type { ObjectQuery, ObjectResult } from "../../../../src/kernel/modules/context-objects.ts";
import { addSourceNote } from "../../../../src/context/sources/intake/attention.ts";
import { deleteSource } from "../../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { answerAsk } from "../../../../src/kernel/asks/asks.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const spaceId = "shop", readers = ["owner", "reader"];
const path = "数据/口径/示例系统/sales.orders.md";
const text = [
  "# sales.orders", "- 种类：表", "- 别名：交易单", "- 最近确认：2026-10-26",
  "## 字段和取值", "| 字段 | 含义 | 常见取值 | 用途 |", "| --- | --- | --- | --- |",
  "| `paid_at` | 到账日期 | 日期 | 对账 |", "| created_at | 下单日期 | 日期 | 按下单时间统计 |",
  "", "- status：订单状态", "~~~", "# 假表", "shadow：示例字段", "~~~",
  "## 问法", "- 订单在哪一天到账？", "## 待确认", "- 退款状态待定",
].join("\n");
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: spaceId, name: "项目 A" });
  await enableDefinitions(app, spaceId);
  await createUser(app, { id: "reader", name: "小林" });
  await addMember(app, spaceId, "reader", "editor");
});
afterEach(() => { syncModules({}); app.db.close(); });

const scope = (tool = "read_source"): ObjectScope => ({ app, spaces: [spaceId], readers, via: { tool } });
const context = (): ToolContext => ({ app, spaceId, spaces: [spaceId], actor: "agent", userId: "owner",
  runId: null, tools: new Set(["read_source", "read_item"]) });
const load = async (args: Record<string, unknown>, tool = "read_source", ctx = context()) => {
  const response = await callTool(ctx, tool, args);
  expect(response.isError, response.text).toBe(false);
  return JSON.parse(response.text) as ObjectResult;
};
const table: ObjectQuery = { kind: "definitions", where: { name: "sales.orders" }, key: "paid_at", fields: ["table", "column", "meaning", "usage"] };

it("同一对象经名称和引用回到同一行同一修订，只把原文声明当线索，示例代码不当字段", async () => {
  const original = await writeWorkFile(app, { spaceId, path, text });
  const ref = "src:" + original.id;
  const result = await load({ source: "table:sales.orders", pick: { key: table.key, fields: table.fields } });
  expect(result).toEqual(await load({ source: ref, pick: { key: table.key, fields: table.fields } }));
  expect(result.status).toBe("found");
  const record = result.records[0];
  expect(record.ref).toBe(ref);
  expect(record.values).toContainEqual({ field: "meaning", key: "paid_at", value: "到账日期", state: "reported", evidence: ref + "#L8-L8" });
  expect(JSON.stringify(record)).not.toMatch(/created_at|下单日期/);
  const all = await load({ source: ref, pick: {} });
  expect(all.records[0].values.filter(v => v.field === "column").map(v => v.value)).toEqual(["paid_at", "created_at", "status"]);
  expect(all.records[0].values).toContainEqual(expect.objectContaining({ field: "pending", state: "conflict" }));
  expect(await load({ source: "table:订单" })).toEqual({ status: "unavailable", records: [] });
  const short = await load({ source: "table:orders" });
  expect(short.status).toBe("candidates");
  expect(JSON.stringify(short)).not.toContain("到账日期");
  const old = await load({ source: ref, pick: { knownAt: "2026-10-01T00:00:00Z" } });
  expect(old).toEqual({ status: "unknown-history", records: [] });
  await writeWorkFile(app, { spaceId, path, base: original.revision, text: text.replace("到账日期", "入账日期") });
  expect(await load({ source: ref, pick: { revision: record.revision } })).toEqual({ status: "changed", records: [] });
  expect(JSON.stringify(await load({ source: ref, pick: {} }))).toContain("入账日期");
  await deleteSource(app, original.id);
  expect(await readObjects(scope(), [table])).toEqual([{ status: "unavailable", records: [] }]);
});

it("只取所有读者共同有权读的原文，排除已标错的行，改权限与关模块立即生效", async () => {
  const source = await writeWorkFile(app, { spaceId, path, text });
  const [first] = await readObjects(scope(), [table]);
  expect(first.status).toBe("found");
  expect(first.partial).toBeUndefined();
  const ref = { ...table, where: { ref: "src:" + source.id } };
  await addSourceNote(app, { sourceId: source.id, lineStart: 8, kind: "wrong", note: "日期定义待复核", by: "owner" });
  const [changed] = await readObjects(scope(), [ref]);
  expect(changed.partial).toBe(true);
  expect(JSON.stringify(changed)).not.toContain("到账日期");
  expect(changed.records[0].revision).not.toBe(first.records[0].revision);
  await setVisibility(app, source.id, "restricted", []);
  expect((await readObjects(scope(), [table, ref])).map(r => r.status)).toEqual(["unavailable", "unavailable"]);
  await setVisibility(app, source.id, "restricted", ["reader"]);
  expect((await readObjects(scope(), [ref]))[0].status).toBe("found");
  await removeMember(app, spaceId, "reader");
  expect((await readObjects(scope(), [ref]))[0].status).toBe("unavailable");
  syncModules({ context: { disabled: ["definitions"] } });
  expect(objectCatalog({ tool: "read_source" })).toEqual([]);
  expect((await readObjects({ ...scope(), readers: ["owner"] }, [ref]))[0].status).toBe("off");
  expect((await callTool(context(), "read_source", { source: source.id })).isError).toBe(true);
});

it("明确限制选择器、字段、消费者和时间窗口，不用当前库代替历史", async () => {
  await writeWorkFile(app, { spaceId, path, text });
  const results = await readObjects(scope(), [{ ...table, fields: ["unknown"] }, { ...table, fields: ["table", "other"] },
    { ...table, effectiveAt: "2025-01-01" }, { ...table, kind: "items" }]);
  expect(results.map(r => r.status)).toEqual(["unsupported", "found", "unknown-history", "off"]);
  expect(results[1].partial).toBe(true);
  expect(results[1].records[0].missing).toEqual(["other"]);
  expect(results[1].records[0].values.map(v => v.field)).toEqual(["table"]);
  expect(objectCatalog({ consumer: "unknown" })).toEqual([]);
  expect(objectCatalog({ consumer: "definitions.inspect" }).map(o => o.kind)).toEqual(["definitions"]);
  expect((await readObjects({ ...scope(), via: { consumer: "definitions.inspect" } }, [table]))[0].status).toBe("found");
  expect((await readObjects({ ...scope(), readers: [] }, [table]))[0].records).toEqual([]);
  expect((await readObjects({ ...scope(), spaces: [] }, [table]))[0].records).toEqual([]);
  const replay = { ...context(), view: { asOf: "2026-04-30" } } as ToolContext;
  expect((await load({ source: "table:sales.orders" }, "read_source", replay)).status).toBe("unknown-history");
});

it("阶段指派与事项归属分开，当前阶段结束不沿用旧人。只关流程仍能查事项", async () => {
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'items.view','space',?,'allow',?,'owner')", "reader", spaceId, new Date().toISOString());
  const item = await upsertItem(app, undefined, { title: "对账", detail: "核对订单", spaceId }, "user");
  await saveFlow(app, JSON.stringify({ id: "review", name: "核实", stages: [
    { id: "check", name: "复核", by: { person: "reader" } }, { id: "next", name: "等待结果", by: "wait" },
  ] }), "user");
  await startFlow(app, item.id, "review", { actor: "owner", userId: "owner" });
  const stage = await getStage(app, item.id, "check");
  const pick = { kind: "flows", key: "check", fields: ["state", "assignee"] };
  const get = () => load({ item_id: item.id, pick }, "read_item");
  const [before] = (await get()).records;
  expect(before.values).toContainEqual(expect.objectContaining({ field: "assignee", key: "check", value: stage.assignee, evidence: expect.stringContaining("&round=1&stage=check") }));
  const owner = await load({ item_id: item.id, pick: { kind: "items" } }, "read_item");
  expect(owner.records[0].values).toContainEqual(expect.objectContaining({ field: "owner", value: "owner" }));
  expect(owner.records[0].values).toContainEqual(expect.objectContaining({ field: "due", state: "empty" }));
  await answerAsk(app, stage.askId!, { choice: 0, by: "reader" });
  const [after] = (await get()).records;
  expect(after.revision).not.toBe(before.revision);
  expect(after.values.find(v => v.field === "assignee")).toMatchObject({ state: "unknown" });
  syncModules({ context: { disabled: ["flows"] } });
  const where = { ref: "item:" + item.id };
  const result = await readObjects({ ...scope("read_item"), readers: ["owner"] }, [{ kind: "items", where }, { kind: "flows", where }]);
  expect(result.map(r => r.status)).toEqual(["found", "off"]);
  expect(objectCatalog({ tool: "read_item" }).map(d => d.kind)).toEqual(["items"]);
  expect(JSON.parse((await callTool(context(), "read_item", { item_id: item.id })).text).flow).toBeNull();
});

it("矛盾释义不擅自选一条，停用指标采集不影响口径查询", async () => {
  const conflict = text.replace("## 问法", "paid_at：下单时间\n## 问法");
  await writeWorkFile(app, { spaceId, path, text: conflict });
  syncModules({ modules: { disabled: ["metrics"] } });
  const [r] = await readObjects(scope(), [table]);
  expect(r.records[0].values.filter(v => v.field === "meaning").map(v => v.state)).toEqual(["conflict", "conflict"]);
  expect(r.partial).toBe(true);
  expect(objectCatalog({ consumer: "definitions.inspect" })).toHaveLength(1);
});

it("事件和指标从原引用查场景、限制和字段，不获得表名。按键取值不串到另一个场景", async () => {
  const input = { spaceId, path: "数据/口径/示例系统/退款申请.md", text: [
    "# 退款申请", "- 种类：事件", "- 别名：orders.refund", "## 是什么", "前端提交",
    "## 用途和适用场景", "字段 | 用途 | 问法 | 易混口径", "---|---|---|---",
    "seen_at | 看曝光 | 几人看过？ | 不是申请", "sent_at | 看申请 | 几人提交？ | 未必成功",
  ].join("\n") };
  const source = await writeWorkFile(app, input);
  const ref = "src:" + source.id;
  const pick = { key: "seen_at", fields: ["column", "usage", "question", "warning", "about"] };
  const result = await load({ source: ref, pick });
  expect(result.status).toBe("found");
  expect(result.records[0].values).toContainEqual(expect.objectContaining({ field: "usage", key: "seen_at",
    value: "看曝光", state: "reported", evidence: ref + "#L9-L9" }));
  expect(JSON.stringify(result)).not.toContain("几人提交");
  expect((await load({ source: "table:orders.refund", pick })).status).toBe("unavailable");
  await setVisibility(app, source.id, "restricted", []);
  expect((await readObjects(scope(), [{ kind: "definitions", where: { ref } }]))[0].records).toEqual([]);
});
