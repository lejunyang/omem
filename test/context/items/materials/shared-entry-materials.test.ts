import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { sourceReadable, setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { deleteSource, getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry } from "../../../../src/context/sources/shared/entries.ts";
import { revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { sharedLinesOf, sharedLinesTask } from "../../../../src/context/items/members/shared-lines.ts";
import { setParent } from "../../../../src/context/items/parent.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { addMaterials, itemMaterials, materialSpaces, materialsBrief, materialViews, prepareMaterials } from "../../../../src/context/items/work/materials.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
afterEach(() => new Promise<void>(r => setImmediate(r)));

function setup(originKey?: string) {
  const app = testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小林"], ["reader", "小陈"], ["blocked", "小周"]]) createUser(app, { id, name });
  createSpace(app, { id: "proj", name: "项目 A" });
  createSpace(app, { id: "other", name: "项目 B" });
  addMember(app, "other", "writer", "contributor");
  for (const who of ["writer", "reader", "blocked"]) {
    addMember(app, "proj", who, "contributor");
    const at = new Date().toISOString();
    for (const cap of ["work.view", "items.view"])
      run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", who, cap, "space", "proj", "allow", at, "owner", at);
  }
  const own = personalSpaceId("writer");
  const original = getSource(app, upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/方案.md", title: "退款方案", text: "先退款\n再补发", meta: { originKey } }).id);
  const share = (spaceId = "proj") => insertEntry(app, { spaceId, sourceId: original.id, proposalId: null, createdBy: "writer" });
  const line = upsertItem(app, undefined, { userId: "owner", spaceId: "proj", kind: "line", title: "退款改造" }, "user");
  addPerson(app, line.id, "reader", {}, "owner");
  const item = (userId = "writer") => upsertItem(app, undefined, { userId, spaceId: personalSpaceId(userId), title: "实现退款" }, "user");
  return { app, own, original, share, line, item };
}

it("事项工具接受条目材料，保存条目和原件 id，移入共享线后只开放条目", async () => {
  const { app, own, original, share, line, item } = setup();
  const entry = share(), it = item("reader");
  const ctx: ToolContext = { app, userId: "reader", runId: null, spaceId: it.spaceId, spaces: null, tools: null, actor: "agent" };
  const added = await callTool(ctx, "upsert_item", { id: it.id, materials_add: [{ kind: "source", ref: `src:${entry.id}#L1`, note: "需求依据" }] });
  expect(added.isError, added.text).toBeFalsy();
  expect(itemMaterials(app, it.id)).toEqual([expect.objectContaining({ ref: entry.id, meta: { hash: original.hash, originalId: original.id, note: "需求依据" } })]);
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: "proj", parentId: line.id });
  expect(await materialSpaces(app, it.id, "reader")).toEqual(["proj"]);
  expect(await materialsBrief(app, it.id, "reader", { spaces: ["proj"] })).toContain(`src:${entry.id}`);
  expect(await materialViews(app, it.id, "reader")).toEqual([expect.objectContaining({ ref: entry.id, spaceId: "proj", title: original.title, readable: true, missing: false })]);
  expect(await sourceReadable(app, "reader", original.id)).toBe(false);
  expect(all(app.db, "select id, space_id from sources where uri = 'notes/方案.md'")).toEqual([{ id: original.id, space_id: own }]);
  upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/方案.md", title: "新版方案", text: "先退款\n再补发\n周五上线" });
  expect((await materialViews(app, it.id, "reader"))[0]).toMatchObject({ title: "新版方案", changed: true });
});

it("原件材料移入共享线时改指合法条目，并保留原件关联", async () => {
  const { app, original, share, line, item } = setup();
  const it = item();
  await addMaterials(app, it.id, [{ kind: "source", ref: original.id }], "writer");
  const entry = share();
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: "proj", parentId: line.id });
  expect(itemMaterials(app, it.id)).toEqual([expect.objectContaining({ ref: entry.id, meta: { hash: original.hash, originalId: original.id } })]);
  expect(await materialSpaces(app, it.id, "reader")).toEqual(["proj"]);
});

it.each(["entry", "original"] as const)("整理 %s 材料时能看到已经挂上的共享线", async kind => {
  const { app, original, share, line, item } = setup("doc:refund-plan");
  const entry = share(), it = item();
  await addMaterials(app, it.id, [{ kind: "source", ref: kind === "entry" ? entry.id : original.id }], "writer");
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: "proj", parentId: line.id });
  expect(itemMaterials(app, it.id)[0].ref).toBe(entry.id);
  expect(sharedLinesOf(app, "doc:refund-plan").map(l => l.id)).toEqual([line.id]);
  const task = sharedLinesTask(app, "writer", [original.id]);
  expect(task).toContain(`线 ${line.id}`);
  expect(task).toContain(`${it.id}「${it.title}」`);
  expect(sharedLinesOf(app, "doc:other-plan")).toEqual([]);
});

it.each(["revoked", "gone"] as const)("条目失效 %s：材料添加与共享线分别提示撤销或原件删除", async state => {
  const { app, original, share, line, item } = setup();
  const entry = share(), it = item();
  await addMaterials(app, it.id, [{ kind: "source", ref: entry.id }], "writer");
  if (state === "revoked") revokeEntry(app, "writer", entry.id, "收回");
  else deleteSource(app, original.id);
  const message = state === "revoked" ? "分享条目已撤销" : "原材料已删除";
  await expect(addMaterials(app, it.id, [{ kind: "source", ref: entry.id }], "writer")).rejects.toThrow(message);
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: personalSpaceId("writer"), parentId: null });
  expect(itemEvents(app, it.id).map(e => e.text).join("\n")).toContain(message);
  expect(await materialViews(app, it.id, "writer")).toEqual([expect.objectContaining({ title: message, readable: false, missing: true })]);
  expect(await materialSpaces(app, it.id, "writer")).toEqual([]);
});

it.each([
  ["material", "revoked"], ["material", "gone"],
  ["citation", "revoked"], ["citation", "gone"],
] as const)("先挂原件 %s 再分享：%s 后挂线提示具体失效原因", async (kind, state) => {
  const { app, original, share, line, item } = setup();
  const it = item();
  if (kind === "material") await addMaterials(app, it.id, [{ kind: "source", ref: original.id }], "writer");
  else upsertItem(app, it.id, { sourceRefs: [`src:${original.id}#L1`] }, "user");
  const entry = share();
  if (state === "revoked") revokeEntry(app, "writer", entry.id, "收回");
  else deleteSource(app, original.id);
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: personalSpaceId("writer"), parentId: null });
  const events = itemEvents(app, it.id).map(e => e.text).join("\n");
  expect(events).toContain(state === "revoked" ? "分享条目已撤销" : "原材料已删除");
  expect(events).not.toContain("只在他自己的空间里");
});

it.each(["revoked", "gone"] as const)("旧原件材料 %s 后，读不到目标空间的人仍看不到失效状态", async state => {
  const { app, original, share, line, item } = setup();
  const it = item("blocked");
  await addMaterials(app, it.id, [{ kind: "source", ref: original.id }], "owner");
  const entry = share(), at = new Date().toISOString();
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", "blocked", "sources.view", "space", "proj", "deny", at, "owner", at);
  if (state === "revoked") revokeEntry(app, "writer", entry.id, "收回");
  else deleteSource(app, original.id);
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: personalSpaceId("blocked"), parentId: null });
  const events = itemEvents(app, it.id).map(e => e.text).join("\n");
  expect(events).toContain("他不能经分享条目读取");
  expect(events).not.toMatch(/分享条目已撤销|原材料已删除/);
});

it("旧原件材料的失效原因只取目标空间的条目，活动条目优先于历史撤销", async () => {
  const { app, original, share, line, item } = setup();
  const it = item();
  await addMaterials(app, it.id, [{ kind: "source", ref: original.id }], "writer");
  const other = share("other");
  revokeEntry(app, "writer", other.id, "收回");
  setParent(app, it.id, line.id);
  expect(itemEvents(app, it.id).map(e => e.text).join("\n")).not.toContain("分享条目已撤销");
  const next = item();
  await addMaterials(app, next.id, [{ kind: "source", ref: original.id }], "writer");
  const first = share();
  revokeEntry(app, "writer", first.id, "收回");
  share();
  setVisibility(app, original.id, "restricted");
  setParent(app, next.id, line.id);
  expect(getItem(app, next.id).parentId).toBeNull();
  const events = itemEvents(app, next.id).map(e => e.text).join("\n");
  expect(events).toContain("只对部分人开放");
  expect(events).not.toContain("分享条目已撤销");
});

it("旧原件材料合并后按原件别名找到目标空间已撤销的条目", async () => {
  const { app, own, original, line, item } = setup();
  const it = item();
  await addMaterials(app, it.id, [{ kind: "source", ref: original.id }], "writer");
  const kept = upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/合并方案.md", title: "合并后的方案", text: "先退款\n再补发" });
  run(app.db, "insert into source_aliases(alias_id,source_id,reason,created_at) values(?,?,?,?)", original.id, kept.id, "同一份材料", new Date().toISOString());
  deleteSource(app, original.id);
  const entry = insertEntry(app, { spaceId: "proj", sourceId: kept.id, proposalId: null, createdBy: "writer" });
  revokeEntry(app, "writer", entry.id, "收回");
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id).parentId).toBeNull();
  expect(itemEvents(app, it.id).map(e => e.text).join("\n")).toContain("分享条目已撤销");
});

it("读不到条目的人仍不能加材料或挂线，撤销状态也不泄露给他", async () => {
  const { app, share, line, item } = setup();
  const entry = share(), it = item("blocked");
  const at = new Date().toISOString();
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", "blocked", "sources.view", "space", "proj", "deny", at, "owner", at);
  await expect(addMaterials(app, it.id, [{ kind: "source", ref: entry.id }], "blocked")).rejects.toThrow(/不能访问/);
  expect(itemMaterials(app, it.id)).toEqual([]);
  await addMaterials(app, it.id, [{ kind: "source", ref: entry.id }], "owner");
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id).parentId).toBeNull();
  expect(await materialViews(app, it.id, "blocked")).toEqual([]);
  revokeEntry(app, "writer", entry.id, "收回");
  await expect(addMaterials(app, it.id, [{ kind: "source", ref: entry.id }], "blocked")).rejects.toThrow(/不能访问/);
});

it.each(["material", "citation"] as const)("先撤销再挂线：读不到条目空间的事项主人不会从 %s 得知状态", async kind => {
  const { app, share, line, item } = setup();
  const entry = share(), it = item("blocked");
  if (kind === "material") await addMaterials(app, it.id, [{ kind: "source", ref: entry.id }], "owner");
  else upsertItem(app, it.id, { sourceRefs: [`src:${entry.id}#L1`] }, "user");
  const at = new Date().toISOString();
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", "blocked", "sources.view", "space", "proj", "deny", at, "owner", at);
  revokeEntry(app, "writer", entry.id, "收回");
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id)).toMatchObject({ spaceId: personalSpaceId("blocked"), parentId: null });
  const events = itemEvents(app, it.id).map(e => e.text).join("\n");
  expect(events).toContain("他不能经分享条目读取");
  expect(events).not.toContain("分享条目已撤销");
});

it("目标空间和原件限制仍生效，同一原件的不同条目分别保存", async () => {
  const { app, original, share, line, item } = setup();
  const first = share(), second = share("other"), it = item();
  await addMaterials(app, it.id, [{ kind: "source", ref: first.id }, { kind: "source", ref: second.id }], "writer");
  expect(itemMaterials(app, it.id).map(m => m.ref)).toEqual([first.id, second.id]);
  revokeEntry(app, "writer", first.id, "收回");
  setParent(app, it.id, line.id);
  expect(getItem(app, it.id).parentId).toBeNull();
  const restricted = item(), live = share();
  await addMaterials(app, restricted.id, [{ kind: "source", ref: live.id }], "writer");
  setVisibility(app, original.id, "restricted");
  await expect(addMaterials(app, item("reader").id, [{ kind: "source", ref: live.id }], "reader")).rejects.toThrow(/不能访问/);
  setParent(app, restricted.id, line.id);
  expect(getItem(app, restricted.id).parentId).toBeNull();
  expect(itemEvents(app, restricted.id).map(e => e.text).join("\n")).toContain("只对部分人开放");
});

it("异步准备后撤销条目，持久化时仍拒绝", async () => {
  const { app, share, item } = setup();
  const entry = share(), it = item();
  const attach = await prepareMaterials(app, [{ kind: "source", ref: entry.id }], "writer", "user");
  revokeEntry(app, "writer", entry.id, "收回");
  expect(() => attach(it.id)).toThrow("分享条目已撤销");
  expect(itemMaterials(app, it.id)).toEqual([]);
});
