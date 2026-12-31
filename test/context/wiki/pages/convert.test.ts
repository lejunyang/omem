import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { pageFile, indexPage, parsePage, readPage, writePage } from "../../../../src/context/wiki/pages/storage.ts";
import { convertPageLinks } from "../../../../src/context/wiki/pages/convert.ts";
import { addressOf } from "../../../../src/context/shared/addresses/address.ts";
import { sourceAt } from "../../../../src/context/shared/addresses/source.ts";

const app = await testApp();
const space = "team", user = "writer";
const convert = (slug: string, apply?: string) => convertPageLinks(app, { user, space, pages: [slug], apply });
const write = (slug: string, body: string, id = space) =>
  writePage(app, id, slug, { meta: { title: slug, asks: ["对账应该查哪些记录"] }, body }, { commit: false });
const doc = (uri: string, title: string, text: string) => upsertSource(app, { spaceId: space, kind: "doc", uri, title, text });

beforeAll(async () => {
  await createUser(app, { id: user, name: "小王" });
  await createUser(app, { id: "reader", name: "小李" });
  for (const id of [space, "other"]) {
    await createSpace(app, { id, name: id });
    await addMember(app, id, user, "editor");
  }
  await addMember(app, space, "reader", "reader");
});
afterAll(async () => { await app.events.emit("close"); app.db.close(); });

it("只转换能核对的目标，保留原页头、行段、版本、失效状态和写作记录，重复执行无修改", async () => {
  const slug = "使用/对账", uri = "退款", title = "渠道说明";
  const s = await doc(uri, title, "第一行\n之前的规则\n第三行");
  await write("规则/到账", "## 例外\n原文");
  await write("规则/不可读", "受限", "other");
  const page = await write(slug, [
    "| 类型 | 链接 |", "| --- | --- |", "| 规则 | [[规则/到账#例外\\|看规则]] |",
    "## 历史", `旧结论见[说明](src:${s.id}#L2-L2)。`,
    "[[other:规则/不可读|外部]] [[缺页]]", "`[[规则/到账]]`", "[未核实](src:missing#L1)",
  ].join("\n"));
  const file = pageFile(app, space, slug);
  const text = readFileSync(file, "utf8").replace("title:", "# 手工注释\ntitle:").replace("\n## 历史", "\n\n\n## 历史");
  writeFileSync(file, text);
  const parsed = parsePage(text);
  await indexPage(app, space, slug, parsed.meta, parsed.body, page.updatedAt);
  await doc(uri, title, "第一行\n修改后的规则\n第三行");
  const before = async () => ({
    time: await one(app.db, "select updated_at,created_at,visibility,asks from pages where id=?", page.id),
    writes: await all(app.db, "select * from page_writes where space_id=? and slug=?", space, slug),
    cites: await all(app.db, "select * from page_cites where page_id=?", page.id),
    anchors: await all(app.db, "select * from cite_anchors where holder=?", "page:" + page.id),
  });
  const old = await before();
  const preview = await convert(slug);
  expect(preview).toMatchObject({ scanned: 1, changed: 1, pageLinks: 1, cites: 1, applied: false });
  expect(preview.issues.map(i => i.reason)).toEqual(["page", "page", "source"]);
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(await one(app.db, "select count(*) n from source_addresses")).toEqual({ n: 0 });
  expect(await convert(slug, preview.revision)).toMatchObject({ applied: true, changed: 1 });
  const href = "omem://spaces/team/sources/文档/渠道说明.md";
  expect(readFileSync(file, "utf8")).toBe(text.replace("[[规则/到账#例外\\|看规则]]", "[看规则](../规则/到账.md#例外)").replace("src:" + s.id, href));
  expect(await before()).toEqual(old);
  expect(await sourceAt(app, addressOf(href)!)).toBe(s.id);
  expect(await convert(slug)).toMatchObject({ changed: 0, pageLinks: 0, cites: 0 });
  expect(await one(app.db, "select count(*) n from audit_events where action='wiki.links'")).toEqual({ n: 1 });
});

it("不能凭旧预检覆盖手工编辑，也不能把未核对页、权限不足的页当成已确认", async () => {
  const slug = "修改中";
  await write("示例/第二页", "用途");
  await write(slug, "[[示例/第二页]]");
  const preview = await convert(slug);
  const file = pageFile(app, space, slug);
  const edit = readFileSync(file, "utf8") + "新增的条款\n";
  writeFileSync(file, edit);
  await expect(convert(slug, preview.revision)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(file, "utf8")).toBe(edit);
  expect((await convert(slug)).issues).toMatchObject([{ reason: "file" }]);
  await expect(convertPageLinks(app, { space, user: "reader" })).rejects.toMatchObject({ status: 403 });
});

it("表格转义、标题中的制表符和全角空格都能消歧，不把改名后的地址认成别的材料", async () => {
  const src = await doc("note/A", "收款\t方案", "证据");
  await doc("note/B", "收款　方案", "另一份");
  const slug = "收款";
  await write(slug, `[查看](src:${src.id}#L1)`);
  const preview = await convert(slug);
  expect(preview.cites).toBe(1);
  await convert(slug, preview.revision);
  const body = (await readPage(app, space, slug)).body;
  const href = body.match(/\]\(([^)]+)\)/)?.[1];
  expect(href).toMatch(/~[a-f0-9]{12}\.md#L1/);
  expect(await sourceAt(app, addressOf(href!)!)).toBe(src.id);
});
