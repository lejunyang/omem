import { afterEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { writeParent } from "../../../../src/context/items/tree.ts";
import { addNext } from "../../../../src/context/items/work/work-http.ts";
import { recordTag } from "../../../../src/context/shared/addresses/record.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { lineDocument } from "../../../../src/context/wiki/records/line.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

async function setup() {
  const app = await testApp();
  apps.push(app);
  const spaceId = "team", userId = "owner";
  await createSpace(app, { id: spaceId, name: "项目 A", kind: "project" });
  const doc = { spaceId, kind: "doc" as const, uri: "doc:plan", title: "上线方案", text: "完成试点" };
  const source = await upsertSource(app, doc);
  const refs = ["src:" + source.id + "#L1"];
  const line = await upsertItem(app, undefined, { kind: "line", title: "上线", spaceId, userId,
    detail: "完成验收 [无关信息](src:secret#L1) wang@example.com", sourceRefs: refs }, "user");
  const at = "2099-03-01T00:00:00.000Z";
  await run(app.db, "update items set now=? where id=?", JSON.stringify({
    at, text: "试点完成", weeks: [{ label: "第一周", text: "核对清单" }],
    people: [{ name: "小王", role: "验收负责人", openId: "ou_hidden" }], runId: "隐藏的运行",
  }), line.id);
  await recordChange(app, { itemId: line.id, origin: "owner", type: "result", summary: "验收通过", risk: "排期紧", refs });
  await addNext(app, line.id, userId, { text: "准备上线", why: "避免延期" });
  const tag = recordTag(spaceId, "lines", line.id);
  const read = (reader = userId) => lineDocument(app, reader, spaceId, tag);
  return { app, doc, source, line, read, tag, at };
}

it("工作线展示有依据的现状、分工、变化和下一步，材料移动后沿用原文行", async () => {
  const { app, line, read, doc, source, at } = await setup();
  const task = await upsertItem(app, undefined, { title: "提交验收报告", spaceId: "team", userId: "owner" });
  await writeParent(app, task.id, line.id);
  const page = (await read())!;
  expect(page).toMatchObject({ id: line.id, title: "上线", updatedAt: at });
  expect(page.href).toContain("omem://spaces/team/lines/上线~");
  for (const part of ["完成验收", "试点完成", "第一周", "核对清单", "小王", "验收负责人", "验收通过", "排期紧", "准备上线", "避免延期", "提交验收报告"])
    expect(page.body).toContain(part);
  expect(page.body).not.toMatch(/^# |无关信息|secret|ou_hidden|隐藏的运行|example.com/m);
  expect(page.body).toContain("omem://spaces/team/sources/文档/上线方案.md#L1");
  await upsertSource(app, { ...doc, text: "前言\n完成试点" });
  expect((await read())!.body).toContain("上线方案.md#L2");
  await setVisibility(app, source.id, "restricted", []);
  expect((await read())!.body).not.toMatch(/验收通过|试点完成|准备上线|上线方案|完成验收/);
});

it("跨空间、私有事项和失效依据不进入正文，部分可见的工作线也不显示全线推断", async () => {
  const { app, line, read, tag } = await setup();
  await createUser(app, { id: "lin", name: "小林" });
  expect(await read("lin")).toBeNull();
  await addMember(app, "team", "lin", "reader");
  expect(await read("lin")).toBeNull();
  const own = await upsertItem(app, undefined, { kind: "line", title: "联调", userId: "lin", spaceId: "team", detail: "核对接口" });
  expect((await lineDocument(app, "lin", "team", recordTag("team", "lines", own.id)))?.body).toContain("核对接口");
  expect(await lineDocument(app, "owner", "personal", tag)).toBeNull();
  expect(await lineDocument(app, "owner", "team", tag.slice(1))).toBeNull();
  for (const spaceId of ["team", "personal"]) {
    const child = await upsertItem(app, undefined, { title: "隐藏事项", spaceId, userId: "owner" });
    await writeParent(app, child.id, line.id);
    if (spaceId === "team") await run(app.db, "update items set visibility='private' where id=?", child.id);
    await recordChange(app, { itemId: child.id, origin: "owner", type: "info", summary: "隐藏进展" });
  }
  const privateDoc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:own", title: "个人计划", text: "另一项计划" });
  await recordChange(app, { itemId: line.id, origin: "owner", type: "info", summary: "隐藏计划", refs: ["src:" + privateDoc.id + "#L1"] });
  const page = (await read())!;
  expect(page.body).toContain("验收通过");
  expect(page.body).not.toMatch(/隐藏|个人计划|试点完成|小王|准备上线/);
  await run(app.db, "update items set visibility='private' where id=?", line.id);
  expect(await read()).toBeNull();
});
