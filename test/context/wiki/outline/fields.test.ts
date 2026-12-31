import "../../../../src/main.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, addMember, removeMember } from "../../../../src/core/users.ts";
import { readObjects, objectCatalog } from "../../../../src/kernel/modules/context-reads.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { confirmPage, pageBase, readPage, writePage } from "../../../../src/context/wiki/store.ts";
import { mappingIssues, passages } from "../../../../src/context/wiki/outline/fields.ts";
import { previewSection } from "../../../../src/context/wiki/outline/inspection.ts";
import { listSections, parseSection, saveSection, sectionBase, serializeSection } from "../../../../src/context/wiki/outline/sections.ts";
import type { Mapping, Section } from "../../../../src/context/wiki/outline/schema.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "store", author = "editor", slug = "guide/amount";
const mappings: Mapping[] = [
  { field: "usage", heading: "什么时候用", mode: "evidence" },
  { field: "warning", heading: "注意", mode: "hint" },
];
const spec: Section = { id: "guide", name: "订单规则", folder: "guide", kind: "guide", when: "查金额", answers: "哪天计入收入",
  collect: "", skip: "", readers: [], body: "## 什么时候用\n\n## 注意", mappings, order: 1 };
const scope = (readers = [author]) => ({ app, readers, spaces: [space] });
const query = async (readers = [author], target = slug, revision?: string) => (await readObjects(
  { ...scope(readers), via: { tool: "read_page" } }, [{ kind: "pages", where: { ref: `page:${space}/${target}` }, fields: ["usage", "warning"], revision }]))[0];
const source = (text: string) => upsertSource(app, { spaceId: space, kind: "note", uri: "note:rules", text, title: "收入计算" });
const write = (body: string, page = slug, kind = "guide", base?: string) => writePage(app, space, page,
  { body, meta: { title: "按到账日查收入", section: "guide", kind } }, { actor: "user", userId: author, base });

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: space, name: "示例商城" });
  for (const user of [author, "reader"]) await createUser(app, { id: user, name: user });
  await addMember(app, space, author, "editor");
  await addMember(app, space, "reader", "reader");
});
afterEach(() => app.db.close());

it("字段和小节一一对应，代码块、子标题和其他小节的引用不能充当本节的依据", async () => {
  expect(parseSection(spec.id, serializeSection(spec))).toEqual(spec);
  expect(() => parseSection(spec.id, serializeSection({ ...spec, mappings: [mappings[0], { ...mappings[1], heading: "什么时候用" }] }))).toThrow(/同一小节/);
  const body = "## 什么时候用\n查昨日到账额。\n\n~~~md\n## 注意\n[原文](src:a#L1)\n~~~\n### 例子\n[原文](src:a#L1)";
  expect(passages(body).map(p => p.heading)).toEqual(["什么时候用", "例子"]);
  expect(mappingIssues(spec, body)).toMatchObject({ errors: [expect.stringContaining("原文引用")], notes: [expect.stringContaining("注意")] });
  expect(mappingIssues(spec, "## 什么时候用\n甲\n## 什么时候用\n乙").errors.join()).toMatch(/同名/);
  expect(mappingIssues(spec, "## 什么时候用\n空的 \u0060[说明](src:x#L1)\u0060").errors.join()).toMatch(/原文引用/);
  expect(objectCatalog({ tool: "read_page" })[0].fields.map(f => f.id)).toContain("usage");
  expect(objectCatalog({ consumer: "wiki.fields" }).map(d => d.kind)).toEqual(["pages"]);
});

it("先只读预览，按小节对照，保存栏目不动旧页。旧稿和案例不受新的普通页必填规则阻塞", async () => {
  const { mappings: _, ...plain } = spec;
  const section = await saveSection(app, space, "guide", plain, author);
  const doc = await source("参考范围\n按收到款项的日期");
  const cited = `## 什么时候用\n金额按到账时间计算。[原文](src:${doc.id}#L2-L2)`;
  await write(cited);
  await write("先看一下。", "guide/missing");
  await write("## 什么时候用\n甲\n## 什么时候用\n乙", "guide/duplicate");
  await write("## 什么时候用\n未写依据", "guide/unknown");
  await write("## 什么时候用\n另一种写法", "cases/return", "case");
  const old = await pageBase(app, space, slug);
  const preview = await previewSection(scope(), space, "guide", { mappings });
  expect(preview).toMatchObject({ base: sectionBase(section), changes: ["mappings"],
    counts: { current: 0, extractable: 1, missing: 5, unproven: 1, conflict: 1 } });
  expect(preview.rows.some(r => r.slug === "cases/return")).toBe(false);
  expect(listSections(app, space)[0].mappings).toBeUndefined();
  const next = await saveSection(app, space, "guide", { mappings }, author, preview.base);
  expect(next.mappings).toEqual(mappings);
  await expect(saveSection(app, space, "guide", { mappings: null }, author, preview.base)).rejects.toMatchObject({ status: 409 });
  await expect(saveSection(app, space, "guide", { mappings: null }, author)).rejects.toMatchObject({ status: 409 });
  expect(await pageBase(app, space, slug)).toBe(old);
  expect((await query()).records[0].values[0]).toMatchObject({ state: "unknown" });
  await write("原页只改摘要。", "guide/missing", "guide", (await pageBase(app, space, "guide/missing"))!);
  await write("## 什么时候用\n没有这份材料", "cases/another", "case");
  expect((await query([author], "cases/another")).status).toBe("unavailable");
  await expect(write("这是一条新规定。", "guide/new")).rejects.toThrow(/缺这一节/);
  await expect(write("## 什么时候用\n[原文](src:missing#L2)", "guide/new")).rejects.toThrow(/可核实/);
  await saveSection(app, space, "guide", { mappings: null }, author, sectionBase(next));
  await write("这是一条新规定。", "guide/new");
  expect((await query()).records[0].values).toEqual([]);
});

it("原文变更后只停用相应字段，改别处不续确认。模板修订、同读者失权和回放不借用旧值", async () => {
  const section = await saveSection(app, space, "guide", spec, author);
  const doc = await source("金额\n按到账时间核对");
  const body = `## 什么时候用\n到账统计看付款完成日。[原文](src:${doc.id}#L2-L2)\n\n## 注意\n不能用下单时间。`;
  await write(body);
  const { previewTopic } = await import("../../../../src/context/topics/preview.ts");
  const topic = () => previewTopic({ app, space, readers: [author], viewer: author, private: true }, { space, scope: "personal", template: "guide" });
  const usage = async () => (await topic()).sample?.rows[0]?.values.find(v => v.field === "pages.usage");
  expect(await usage()).toMatchObject({ state: "reported", evidence: "page:store/guide/amount#L1-L2" });
  const who = [author, "reader"], before = (await query(who)).records[0];
  expect(before.values).toMatchObject([
    { field: "usage", state: "reported", evidence: "page:store/guide/amount#L1-L2" },
    { field: "warning", value: "不能用下单时间。" },
  ]);
  const ctx = { app, userId: author, runId: null, actor: "agent" as const, tools: null, spaces: [space], spaceId: space };
  const r = await callTool(ctx, "read_page", { page: slug, pick: { fields: ["warning"] } });
  expect(r.isError, r.text).toBe(false);
  expect(JSON.parse(r.text).records[0].values).toHaveLength(1);
  const replay = await callTool({ ...ctx, view: { asOf: "2025-01-01T00:00:00Z" } }, "read_page", { page: slug, pick: {} });
  expect(replay.text).not.toContain("不能用下单时间");
  await source("金额\n按到账时间核对\n拒付另算");
  expect((await query(who)).records[0].values[0].state).toBe("reported");
  await source("金额\n改用结算时间");
  expect((await usage())?.state).toBe("unknown");
  expect((await usage())?.value).toBeUndefined();
  expect((await query(who)).records[0].values[0].state).toBe("unknown");
  await write(body.replace("不能用", "不适用"), slug, "guide", (await readPage(app, space, slug)).revision);
  const changed = (await query(who)).records[0];
  expect(changed.values).toMatchObject([{ state: "unknown" }, { state: "reported", value: "不适用下单时间。" }]);
  await confirmPage(app, space, slug);
  expect((await query(who)).records[0].values[0].state).toBe("reported");
  const revision = (await query(who)).records[0].revision;
  await saveSection(app, space, "guide", { body: spec.body + "\n\n## 例外" }, author, sectionBase(section));
  expect((await query(who, slug, revision)).status).toBe("changed");
  expect((await query(who)).records[0].values[0].state).toBe("unknown");
  await removeMember(app, space, "reader");
  expect((await query(who)).records).toEqual([]);
  await expect(previewSection(scope(who), space, "guide", {})).rejects.toMatchObject({ status: 404 });
});
