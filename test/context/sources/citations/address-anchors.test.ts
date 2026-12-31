import { afterAll, expect, it } from "vitest";
import { createSpace } from "../../../../src/core/spaces.ts";
import { dbTurn } from "../../../../src/core/db.ts";
import { now } from "../../../../src/core/util.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { insertEntry } from "../../../../src/context/sources/shared/entries.ts";
import { anchorHolder, citeText, holderAnchors } from "../../../../src/context/sources/links/cite-anchors.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { indexPage } from "../../../../src/context/wiki/pages/storage.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());
await createSpace(app, { id: "project-a", name: "项目 A" });
await createSpace(app, { id: "project-b", name: "项目 B" });

const index = (slug: string, body: string) =>
  dbTurn(() => indexPage(app, "project-a", slug, { title: "说明" }, body, now()));

it("段落随原件移动，保留标题、尖括号和代码示例，旧地址不会跟到重名文档", async () => {
  const doc = { spaceId: "project-a", kind: "doc" as const, uri: "guide.md", title: "说明", text: "标题\n先核对资料\n再安排发货" };
  const { id } = await upsertSource(app, doc);
  const address = "omem://spaces/project-a/sources/文档/说明.md";
  const link = '[流程 #L2](<' + address + '#L2-L3> "说明")';
  const examples = '\n`' + link + '`\n~~~\n[示例](' + address + '#L1)\n[旧示例](src:' + id + '#L1)\n~~~';
  const holder = "page:project-a/guide";
  await index("guide", link + examples);
  expect(await holderAnchors(app, holder)).toMatchObject([{ source_id: id, line_start: 2, line_end: 3 }]);
  const next = { ...doc, title: "发货说明", text: "前言\n" + doc.text };
  await upsertSource(app, next);
  await upsertSource(app, { ...doc, uri: "other.md", text: "其他规定" });
  await dbTurn(() => anchorHolder(app, holder));
  expect(await citeText(app, holder, link + examples)).toBe(link.replace("#L2-L3", "#L3-L4") + examples);
  expect(await citeText(app, holder, `[旧](src:${id}#L2-L3)`)).toBe(`[旧](src:${id}#L3-L4)`);
  await upsertSource(app, { ...next, text: "流程重写" });
  expect(await citeText(app, holder, link)).toBe(link + "（材料已改）");
  await deleteSource(app, id);
  expect(await citeText(app, holder, link)).toBe(link + "（材料已删）");
});

it("共享地址跟踪原件行号，口径按工作文件定位，其他空间同名文档不能替代缺失地址", async () => {
  const doc = { spaceId: "project-b", kind: "doc" as const, uri: "terms.md", title: "术语", text: "术语说明" };
  const def = { spaceId: "project-a", kind: "work" as const, uri: "work/数据/口径/系统/对象.md", title: "对象", text: "对象定义" };
  const original = await upsertSource(app, doc);
  const file = await upsertSource(app, def);
  await dbTurn(() => insertEntry(app, { spaceId: "project-a", sourceId: original.id, proposalId: null, createdBy: "writer" }));
  const shared = "[术语](omem://spaces/project-a/sources/共享/术语.md#L1)";
  const definition = "<omem://spaces/project-a/definitions/系统/对象.md#L1>";
  const absent = shared.replace("共享", "文档");
  const holder = "page:project-a/terms";
  await index("terms", shared + definition + absent);
  expect((await holderAnchors(app, holder)).map(r => r.source_id).sort()).toEqual([original.id, file.id].sort());
  await upsertSource(app, { ...doc, text: "前言\n" + doc.text });
  await upsertSource(app, { ...def, text: "前言\n目录\n" + def.text });
  expect(await citeText(app, holder, shared + definition + absent)).toBe(shared.replace("#L1", "#L2") + definition.replace("#L1", "#L3") + absent);
});

it("原件迁出空间后，旧地址不再跟随原件的变化", async () => {
  const doc = { spaceId: "project-a", kind: "doc" as const, uri: "process.md", title: "流程", text: "提交申请" };
  const { id } = await upsertSource(app, doc);
  const link = "[流程](omem://spaces/project-a/sources/文档/流程.md#L1)";
  const holder = "page:project-a/process";
  await index("process", link);
  await upsertSource(app, { ...doc, text: "前言\n" + doc.text });
  expect(await citeText(app, holder, link)).toBe(link.replace("#L1", "#L2"));
  await dbTurn(() => moveSource(app, id, "project-b", "归档"));
  expect(await citeText(app, holder, link)).toBe(link);
});
