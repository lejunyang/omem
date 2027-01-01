import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { acceptsDefinitions } from "../../../../src/context/metrics/accepts.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import type { Section } from "../../../../src/context/wiki/outline/schema.ts";
import { listSections, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { settleContextState } from "../../../../src/kernel/modules/context-state.ts";
import { testApp } from "../../../helpers.ts";

const space = "shop", app = await testApp();
const tokens: Record<string, string> = {};
let server: FastifyInstance;
const refund: Omit<Section, "id"> = {
  name: "退款", folder: "refund", kind: "guide", answers: "能不能退，多久到账", when: "问退款的规则和进展", collect: "", skip: "", readers: [], order: 1,
  body: "## 生效日期\n\n## 规则",
  fields: [{ name: "生效日期", type: "date", check: "hint" }],
  contents: [{ kind: "definitions" }, { kind: "items", where: { title: "退款", status: "进行中" } }],
};

beforeAll(async () => {
  await createSpace(app, { id: space, name: "示例商城", kind: "project" });
  for (const [id, name] of [["reader", "小林"], ["stranger", "小周"]]) {
    await createUser(app, { id, name });
    tokens[id] = await createApiToken(app, id);
  }
  await addMember(app, space, "reader", "reader");
  await saveSection(app, space, "refund", refund, "owner");
  const page = (slug: string, title: string, body: string) =>
    writePage(app, space, slug, { meta: { title, section: "refund" }, body }, { commit: false, userId: "owner" });
  await page("refund/seven-days", "七天无理由", "## 生效日期\n2026-12-01\n\n## 规则\n签收七天内能退。");
  await page("refund/coupon", "券不退", "## 生效日期\n2026-06-01\n\n## 规则\n用掉的券不退。");
  await page("refund/partial", "部分退款", "## 规则\n按商品退。");
  // 建栏目以前就有的，还没归栏；目录说明页不用归。
  for (const slug of ["refund/old-rule", "refund/index", "other/rule"]) await writePage(app, space, slug, { meta: { title: slug }, body: "按商品退。" }, { commit: false, userId: "owner" });
  await writeWorkFile(app, { spaceId: space, path: "数据/口径/示例系统/refund_orders.md", text: "# 退款单 refund_orders\n- 别名：退款" });
  await upsertItem(app, undefined, { spaceId: space, title: "退款到账慢要查", userId: "owner", status: "open" }, "user");
  await upsertItem(app, undefined, { spaceId: space, title: "退款文案已经改完", userId: "owner", status: "done" }, "user");
  await upsertItem(app, undefined, { spaceId: space, title: "换首页的图", userId: "owner", status: "open" }, "user");
  server = await startServer(app, { port: 0, quiet: true });
});
afterEach(() => settleContextState({ modules: [], off: [], disabled: [] }));
afterAll(async () => { await server?.close(); app.db.close(); });

const list = async (args: object = {}, opts: Partial<ToolContext> = {}) => {
  const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: space, spaces: [space], tools: null, actor: "agent", ...opts };
  return (await callTool(ctx, "list_pages", { section: "refund", ...args })).text;
};
const open = (user = "", fields?: object[]) => server.inject({
  method: "GET", url: `/api/wiki/${space}/sections/refund/open${fields ? `?fields=${encodeURIComponent(JSON.stringify(fields))}` : ""}`,
  ...(user && { headers: { authorization: `Bearer ${tokens[user]}` } }),
});
const change = (patch: object) => saveSection(app, space, "refund", patch, "owner", sectionBase(listSections(app, space)[0]));

it("打开“退款”一栏看得到页面、口径和进行中的事项，能按生效日期筛，缺日期的有提示", async () => {
  const text = await list();
  expect(text).toContain("- refund/seven-days「七天无理由」（生效日期 2026-12-01）");
  expect(text).toContain("- refund/partial「部分退款」（没写生效日期）");
  expect(text).toMatch(/口径：\n- src:\w+「退款单/);
  expect(text).toMatch(/事项（标题含“退款”，进行中）：\n- item:\w+「退款到账慢要查」进行中/);
  expect(text).not.toMatch(/退款文案已经改完|换首页的图/);

  const { section, total, unfiled, pages, contents } = (await open()).json();
  expect(unfiled).toBe(1);
  expect({ name: section.name, total, slugs: pages.map((p: { slug: string }) => p.slug) })
    .toEqual({ name: "退款", total: 3, slugs: ["refund/coupon", "refund/partial", "refund/seven-days"] });
  expect(pages[1].fields).toEqual([{ name: "生效日期", state: "empty" }]);
  expect(contents).toMatchObject([
    { kind: "definitions", label: "口径", where: "", rows: [{ title: expect.stringContaining("退款单"), href: expect.stringContaining("omem:") }] },
    { kind: "items", where: "标题含“退款”，进行中", rows: [{ title: "退款到账慢要查", status: "进行中" }] },
  ]);

  // 筛过以后只列对得上的页面，现查的内容不再重复一遍。
  const recent = [{ name: "生效日期", from: "2026-07-01" }];
  const filtered = await list({ fields: recent });
  expect(filtered).toMatch(/^- refund\/seven-days/);
  expect(filtered).toContain("另有 1 页没写好这几项");
  expect(filtered).not.toContain("口径");
  expect((await open("", recent)).json()).toMatchObject({ total: 3, unsaid: 1, pages: [{ slug: "refund/seven-days" }] });
  expect((await open("", [{ name: "颜色", is: "红" }])).json()).toMatchObject({ error: expect.stringContaining("没有字段「颜色」") });
});

it("权限按打开的人算：看不到的不列，也不说有几条；空间外的人打不开", async () => {
  await upsertItem(app, undefined, { spaceId: space, title: "退款里的私事", userId: "owner", status: "open", visibility: "private" } as never, "user");
  await run(app.db, "update items set visibility='private' where title='退款里的私事'");
  const shown = (user: string) => open(user).then(r => r.json().contents.find((c: { kind: string }) => c.kind === "items").rows.map((r: { title: string }) => r.title).sort());
  // 没开“看事项”的成员看不到别人的，有几条也不说。
  expect(await shown("reader")).toEqual([]);
  expect(await list({}, { userId: "reader" })).toContain("事项（标题含“退款”，进行中）：没有");
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('reader','items.view','space',?,'allow',?,'owner')", space, new Date().toISOString());
  // 仅私下的在共享空间里谁打开都不列。
  for (const user of ["", "reader"]) expect(await shown(user)).toEqual(["退款到账慢要查"]);
  const both = await list({}, { view: undefined, userId: "reader" });
  expect(both).toContain("退款到账慢要查");
  expect(both).not.toMatch(/私事|还有/);
  expect([403, 404]).toContain((await open("stranger")).statusCode);
  // 这个角色没有读事项的工具，就不该从栏目里看到。
  expect(await list({}, { tools: new Set(["list_pages", "read_page", "read_source"]) })).not.toContain("事项");
});

it("关掉口径或事项这一类时不列它，也不报错，写着的栏目照样能改", async () => {
  settleContextState({ modules: [], off: [], disabled: ["definitions", "items"] });
  const text = await list();
  expect(text).toContain("七天无理由");
  expect(text).not.toMatch(/口径|事项|另外现查/);
  expect((await open()).json().contents).toEqual([]);
  await change({ when: "问退款的规则" });
  expect(listSections(app, space)[0].contents).toEqual(refund.contents);
});

it("工作线、人物和群聊、目录下的材料照各自的权限列", async () => {
  await upsertItem(app, undefined, { spaceId: space, title: "退款改造", userId: "owner", kind: "line" }, "user");
  const chat = await upsertSource(app, { spaceId: space, kind: "chat", uri: "lark:oc_docs", title: "项目 A", text: "讨论退款对账\n确认负责人" });
  const runId = (await createRun(app, { kind: "ingest", userId: "owner", spaceId: space, title: "整理" })).id;
  await writeProfileFact(app, { subject: "chat:oc_docs", aspect: "purpose", text: "讨论退款对账", refs: [`src:${chat.id}#L1`] }, { userId: "owner", runId, by: "ingest" });
  for (const uri of ["refund/制度.md", "refund/流程.md", "other/别的.md"]) await upsertSource(app, { spaceId: space, kind: "doc", uri, title: uri.slice(0, -3), text: "正文" });
  const under = "dir:refund";
  await change({ contents: [{ kind: "lines" }, { kind: "people" }, { kind: "sources", where: { under } }] });
  const rows = async () => Object.fromEntries((await open()).json().contents.map((c: { kind: string; where: string; rows: { title: string }[] }) => [c.kind, [c.where, ...c.rows.map(r => r.title)]]));
  expect(await rows()).toEqual({ lines: ["", "退款改造"], people: ["", "项目 A"], sources: ["在 「refund」 下", expect.any(String), expect.any(String)] });
  expect((await rows()).sources.slice(1).sort()).toEqual(["refund/制度", "refund/流程"].sort());
  // 依据看不到了，画像也就没有了。
  await run(app.db, "update sources set visibility='private' where id=?", chat.id);
  expect((await open("reader")).json().contents.find((c: { kind: string }) => c.kind === "people").rows).toEqual([]);
  settleContextState({ modules: [], off: [], disabled: ["people", "lines"] });
  expect(Object.keys(await rows())).toEqual(["sources"]);
});

it("写错的条件说清哪里错；手写的文件写错了照样打得开，那一类说明列不出来", async () => {
  for (const [contents, text] of [
    [[{ kind: "orders" }], "没有「orders」这一类，能列的有"], [[{ kind: "items", where: { status: "进行" } }], "事项没有状态「进行」，可以写 进行中、等待中"],
    [[{ kind: "definitions", where: { status: "进行中" } }], "口径不分状态"], [[{ kind: "sources" }], "材料要写 under"], [[{ kind: "items", where: { under: "dir:a" } }], "事项不按目录挑"],
  ] as const) await expect(change({ contents })).rejects.toThrow(text);
  const { writeFileSync, readFileSync } = await import("node:fs"), { join } = await import("node:path");
  const file = join(app.libraryDir, space, "sections", "refund.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("kind: lines", "kind: line"));
  const text = await list();
  expect(text).toContain("七天无理由");
  expect(text).toContain("line列不出来，栏目文件里写错了：没有「line」这一类");
});

it("口径收不收看有没有栏目列它；不写现查内容的栏目照原样列", async () => {
  await change({ contents: [{ kind: "definitions" }] });
  expect(acceptsDefinitions(app, space)).toBe(true);
  await change({ contents: null, fields: null });
  expect(acceptsDefinitions(app, space)).toBe(false);
  expect(await list()).toBe("- refund/coupon「券不退」\n- refund/partial「部分退款」\n- refund/seven-days「七天无理由」");
  await expect(writeWorkFile(app, { spaceId: space, path: "数据/口径/示例系统/new.md", text: "# 新的" })).rejects.toThrow(/收录数据口径/);
});
