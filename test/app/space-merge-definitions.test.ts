import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import "../../src/main.ts";
import * as rows from "../../src/app/space-merge/rows.ts";
import { mergeSpace } from "../../src/app/space-merge/index.ts";
import { aliasTarget } from "../../src/context/sources/links/duplicates.ts";
import { getSource, sourceText, upsertSource } from "../../src/context/sources/store.ts";
import { workBase, writeWorkFile } from "../../src/context/sources/work.ts";
import { wikiDocument, wikiRecords } from "../../src/context/wiki/records/catalog.ts";
import { definitionBinding } from "../../src/context/wiki/records/files.ts";
import { migrateDefinitions } from "../../src/context/wiki/records/migrate.ts";
import { readPage, staleDetail, writePage } from "../../src/context/wiki/store.ts";
import { one } from "../../src/core/db.ts";
import { git } from "../../src/core/git.ts";
import { createSpace, findSpace, relateSpaces } from "../../src/core/spaces.ts";
import { enableDefinitions, testApp } from "../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());
const path = "数据/口径/结算/到账日期.md", uri = "work/" + path;
const intro = "# 到账日期\n\n系统：结算\n种类：表\n完整表名：payments.transfers\n\n## 是什么\n\n结算后的银行到账日。";
const file = (space: string, name = "到账日期.md") => join(app.libraryDir, space, "definitions", "结算", name);
const read = (space: string, name?: string) => readFileSync(file(space, name), "utf8");
const write = async (space: string, text: string) =>
  writeWorkFile(app, { spaceId: space, path, text, mode: "replace", base: await workBase(app, space, path), readers: ["owner"] });
const merge = (from: string, into: string) => mergeSpace(app, from, { into, dryRun: false }, "owner", false);
/** 从目录点进去，和网页走的是同一条路。 */
async function open(space: string) {
  const [row] = (await wikiRecords(app, "owner", space)).filter(r => r.kind === "definitions");
  return wikiDocument(app, "owner", space, "definitions", row.slug.slice(-13));
}
async function create(...ids: string[]) {
  for (const id of ids) await createSpace(app, { id, name: id, kind: "project" });
  await enableDefinitions(app, ...ids);
}

it("合并后口径能打开、能改、能再合并一次，正文里的地址改到新空间", async () => {
  await create("team", "north", "south");
  await upsertSource(app, { spaceId: "team", kind: "doc", uri: "receipts", title: "银行回单", text: "到账以回单为准\n撤销的不算" });
  await writePage(app, "team", "rules/refund", { meta: { title: "退款规则" }, body: "隔天到账" });
  await relateSpaces(app, "team", "south", { origin: "owner" });
  const receipt = (space: string) => `[回单](omem://spaces/${space}/sources/文档/银行回单.md#L1-L2)`;
  const rule = (space: string) => `见 [退款规则](omem://spaces/${space}/wiki/rules/refund.md)。`;
  const { id } = await write("team", `${intro}\n\n${rule("team")}\n\n## 依据\n\n${receipt("team")}`);
  await write("south", `${intro}\n\n${rule("team")}\n\n## 依据\n\n${receipt("team")}`);
  // 引的正是带链接的那一行。
  const cited = (space: string) => `先看 [到账日期](omem://spaces/${space}/definitions/结算/到账日期.md#L11)。`;
  await writePage(app, "south", "guide", { meta: { title: "对账指南" }, body: cited("team") });
  expect(await one(app.db, "select line_start from page_cites where page_id='south/guide' and source_id=?", id)).toEqual({ line_start: 11 });

  expect(await merge("team", "north")).toMatchObject({ phase: "done" });
  expect(await findSpace(app, "team")).toBeNull();
  expect(existsSync(file("team"))).toBe(false);
  expect(await definitionBinding(app, id)).toMatchObject({ space: "north", uri });
  const text = `${intro}\n\n${rule("north")}\n\n## 依据\n\n${receipt("north")}`;
  expect(await open("north")).toMatchObject({ id, body: text, editable: true, href: "omem://spaces/north/definitions/结算/到账日期.md" });
  expect(await sourceText(app, id)).toContain(rule("north"));
  expect(await one(app.db, "select 1 from chunks where source_id=? and text like '%spaces/team/%'", id)).toBeUndefined();
  // 别的空间引用这里的材料和页面，地址也跟着改，仍能打开。引用这份口径的页面不因此标成依据有变。
  expect(await open("south")).toMatchObject({ body: text, editable: true });
  expect((await readPage(app, "south", "guide")).body).toContain(cited("north"));
  expect(await staleDetail(app, "south")).toEqual([]);
  for (const space of ["north", "south"]) expect(await migrateDefinitions(app, { user: "owner", space })).toMatchObject({ ready: 1, changed: 0, issues: [] });
  expect(git(app.libraryDir, ["status", "--porcelain"]).stdout).toBe("");

  await write("north", text + "\n\n## 常见问法\n\n款是哪天到的？");
  expect(read("north")).toContain("款是哪天到的？");
  await create("west");
  await merge("north", "west");
  expect(existsSync(file("north"))).toBe(false);
  expect(await open("west")).toMatchObject({ id, editable: true, body: expect.stringContaining(receipt("west") + "\n\n## 常见问法") });
});

it("合并中途失败，文件、归属和正文都还在原处，再来一次照常完成", async () => {
  await create("shop", "mall", "desk");
  await writePage(app, "shop", "rules/refund", { meta: { title: "退款规则" }, body: "隔天到账" });
  const body = `${intro}\n\n见 [退款规则](omem://spaces/shop/wiki/rules/refund.md)。`;
  const { id } = await write("shop", body);
  await write("desk", body);
  const before = await definitionBinding(app, id), index = await sourceText(app, id);
  vi.spyOn(rows, "mergeRows").mockRejectedValueOnce(new Error("中断"));
  await expect(merge("shop", "mall")).rejects.toThrow("中断");
  expect([read("shop"), read("desk")]).toEqual([body, body]);
  expect(existsSync(file("mall"))).toBe(false);
  expect(await definitionBinding(app, id)).toEqual(before);
  expect(await sourceText(app, id)).toBe(index);
  expect(await merge("shop", "mall")).toMatchObject({ phase: "done" });
  expect(await open("mall")).toMatchObject({ id, editable: true, body: body.replace("spaces/shop/", "spaces/mall/") });
});

it("目标空间已有同名口径时留目标那份，被并掉的正文和旁边的文件都不丢", async () => {
  await create("east", "hub");
  const dropped = await write("east", intro + "\n\n原空间的说法"), kept = await write("hub", intro + "\n\n目标空间的说法");
  // 手改过还没同步，别处没有这一句。
  writeFileSync(file("east"), read("east") + "，本地补充");
  for (const name of ["到账日期.remote.md", "其他.md"]) writeFileSync(file("east", name), name + " 的内容");
  mkdirSync(dirname(file("hub")), { recursive: true });
  writeFileSync(file("hub", "其他.md"), "目标空间自己的");
  // 很早的旧稿，路径放不进 Wiki。它没有文件，不拦着合并。
  const old = intro.replace("到账日期", "银行流水").replace("transfers", "statements");
  const odd = await upsertSource(app, { spaceId: "east", kind: "work", uri: "work/数据/口径/结算\\银行流水.md", title: "银行流水", text: old });
  await merge("east", "hub");
  expect((await getSource(app, odd.id)).spaceId).toBe("hub");
  expect(await sourceText(app, odd.id)).toBe(old);
  expect(await open("hub")).toMatchObject({ id: kept.id, editable: true, body: intro + "\n\n目标空间的说法" });
  expect(await definitionBinding(app, kept.id)).toMatchObject({ space: "hub", uri });
  expect(await definitionBinding(app, dropped.id)).toBeNull();
  expect(await aliasTarget(app, dropped.id)).toBe(kept.id);
  expect((await one<{ text: string }>(app.db, "select text from sources where id=?", dropped.id))!.text).toContain("原空间的说法，本地补充");
  expect(["到账日期.remote.md", "其他.md", "其他.east.md"].map(name => read("hub", name))).toEqual(["到账日期.remote.md 的内容", "目标空间自己的", "其他.md 的内容"]);
  await write("hub", intro + "\n\n目标空间改了说法");
  expect(read("hub")).toContain("目标空间改了说法");
});
