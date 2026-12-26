import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry } from "../../../../src/context/sources/shared/entries.ts";
import { revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { checkMemory } from "../../../../src/context/memory/quality.ts";
import { refExcerpt, refName, validateItemRefs } from "../../../../src/context/items/work/evidence.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { joinLine } from "../../../../src/context/items/members/shared-lines.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";

/**
 * 重构第 4 期 P14b-2：记忆、事项和共享线认材料分享条目（src:<条目 id>）。条目按目标空间和有效授权判断，
 * 撤销和原件删除分别说明；没有条目的旧引用照旧。
 */
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
afterEach(() => new Promise<void>(r => setImmediate(r)));

async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["xl", "小林"], ["reader", "小陈"], ["outsider", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  await addMember(app, "proj", "xl", "contributor");
  await addMember(app, "proj", "reader", "reader");
  await addMember(app, "other", "outsider", "editor");
  const at = new Date().toISOString();
  // 看工作线 and 看事项 in 项目 A, as a shared line asks of whoever follows it.
  for (const who of ["xl", "reader"]) for (const cap of ["work.view", "items.view"])
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", who, cap, "space", "proj", "allow", at, OWNER, at);
  const own = personalSpaceId("xl");
  const original = await upsertSource(app, { spaceId: own, kind: "doc", uri: "notes/退款方案.md", title: "退款方案", text: "第一行：先退款\n第二行：再补发\n第三行：周五上线" });
  const share = (spaceId = "proj") => insertEntry(app, { spaceId, sourceId: original.id, proposalId: null, createdBy: "xl" });
  return { app, own, original, share };
}
const status = async (fn: () => unknown | Promise<unknown>) => { try { await fn(); } catch (error) { return error instanceof HttpError ? `${error.status} ${error.message}` : String(error); } return "ok"; };

it("事项引用认条目：按条目空间和授权，行号是原件的，撤销与删除分别说明", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  const ref = `src:${entry.id}#L1-L2`;
  expect(await status(() => validateItemRefs(app, [ref], "reader", ["proj"]))).toBe("ok");
  expect(await status(() => validateItemRefs(app, [`src:${entry.id}`], "reader"))).toBe("ok");
  // Not a reader of the entry's space, or outside the run's spaces: as for any source of that space.
  expect(await status(() => validateItemRefs(app, [ref], "outsider"))).toBe("403 无权引用空间 proj 的来源");
  expect(await status(() => validateItemRefs(app, [ref], "reader", ["other"]))).toBe("403 无权引用空间 proj 的来源");
  // The original's own space never lets anyone in: 小陈 cannot cite the original by its id.
  expect(await status(() => validateItemRefs(app, [`src:${original.id}#L1`], "reader"))).toMatch(/^403/);
  expect(await status(() => validateItemRefs(app, [`src:${entry.id}#L4`], "reader"))).toBe(`400 来源行号越界：src:${entry.id}#L4`);
  expect(await refExcerpt(app, ref, 60, "reader")).toEqual({ title: "退款方案", text: "第一行：先退款 第二行：再补发", spaceId: "proj" });
  expect(await refName(app, ref, "reader")).toBe("《退款方案》");
  expect(await refExcerpt(app, ref, 60, "outsider")).toBeNull();
  // Restricted by hand: only its viewers, whatever space the entry opens.
  await setVisibility(app, original.id, "restricted");
  expect(await status(() => validateItemRefs(app, [ref], "reader"))).toBe(`403 无权引用 ${ref}`);
  expect(await refExcerpt(app, ref, 60, "reader")).toBeNull();
  await setVisibility(app, original.id, "space");
  await revokeEntry(app, "xl", entry.id, "收回");
  expect(await status(() => validateItemRefs(app, [ref], "reader"))).toBe(`400 分享条目已撤销：${ref}`);
  expect(await status(() => validateItemRefs(app, [ref], "outsider"))).toBe("403 无权引用空间 proj 的来源");
  expect(await refExcerpt(app, ref, 60, "reader")).toBeNull();
  const again = await share();
  await deleteSource(app, original.id);
  expect(await status(() => validateItemRefs(app, [`src:${again.id}`], "reader"))).toBe(`400 原材料已删除：src:${again.id}`);
  // An id that is neither: as before.
  expect(await status(() => validateItemRefs(app, ["src:nothing-here"], "reader"))).toBe("400 来源不存在或已删除：src:nothing-here");
});

it("记忆的引用校验认条目，撤销和原件删除各说各的，别的检查不变", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  const problems = async (refs: string[]) => (await checkMemory(app, { spaceId: "proj", kind: "fact", content: "退款先退后补，周五上线", sourceRefs: refs })).filter((p) => p.code === "bad-source").map((p) => p.message);
  expect(await problems([`src:${entry.id}#L1-L2`, `src:${original.id}#L1`])).toEqual([]);
  expect(await problems(["src:nothing-here"])).toEqual(["这些材料不存在：nothing-here。引用要用 read_source 给出的材料 id。"]);
  await revokeEntry(app, "xl", entry.id, "");
  expect(await problems([`src:${entry.id}#L1`, "src:nothing-here"])).toEqual([
    "这些材料不存在：nothing-here。引用要用 read_source 给出的材料 id。",
    `这些引用读不到了：${entry.id}（分享条目已撤销）。换成现有的依据。`,
  ]);
  const again = await share();
  await deleteSource(app, original.id);
  expect(await problems([`src:${again.id}`])).toEqual([`这些引用读不到了：${again.id}（原材料已删除）。换成现有的依据。`]);
});

it("挂到共同的线：引用的原件在线的空间有条目时移进去，引用改成条目 id（行号不变），正文只有一份", async () => {
  const { app, own, original, share } = await setup();
  const line = await upsertItem(app, undefined, { userId: OWNER, spaceId: "proj", kind: "line", title: "退款改造" }, "user");
  await addPerson(app, line.id, "reader", { role: "测试" }, OWNER);
  const cites = (title: string, refs: string[]) => upsertItem(app, undefined, { userId: "xl", spaceId: own, title, sourceRefs: refs }, "user");

  // Not shared to 项目 A yet: it stays with 小林, as before entries were known.
  const first = await cites("做退款接口", [`src:${original.id}#L2`]);
  expect((await joinLine(app, line.id, first.id, { basis: "同一件事", actor: "user" })).mode).toBe("linked");
  expect(await getItem(app, first.id)).toMatchObject({ spaceId: own, sourceRefs: [`src:${original.id}#L2`] });

  const entry = await share();
  const second = await cites("补发逻辑", [`src:${original.id}#L2-L3`, `src:${original.id}`]);
  expect((await joinLine(app, line.id, second.id, { basis: "同一件事", actor: "user" })).mode).toBe("moved");
  expect(await getItem(app, second.id)).toMatchObject({ spaceId: "proj", parentId: line.id, sourceRefs: [`src:${entry.id}#L2-L3`, `src:${entry.id}`] });
  // One original row, no copy in 项目 A.
  expect(await all(app.db, "select id from sources where uri = 'notes/退款方案.md'")).toEqual([{ id: original.id }]);

  // Citing the entry itself works the same; an entry of another space or one taken back does not.
  const third = await cites("周五上线", [`src:${entry.id}#L3`]);
  expect((await joinLine(app, line.id, third.id, { basis: "同一件事", actor: "user" })).mode).toBe("moved");
  expect((await getItem(app, third.id)).sourceRefs).toEqual([`src:${entry.id}#L3`]);
  await addMember(app, "other", "xl", "reader");
  const elsewhere = await share("other");
  const fourth = await cites("项目 B 的说法", [`src:${elsewhere.id}#L1`]);
  await revokeEntry(app, "xl", entry.id, "收回");
  expect((await joinLine(app, line.id, fourth.id, { basis: "同一件事", actor: "user" })).mode).toBe("linked");
  const fifth = await cites("撤回后的引用", [`src:${entry.id}#L1`]);
  expect((await joinLine(app, line.id, fifth.id, { basis: "同一件事", actor: "user" })).mode).toBe("linked");
  expect((await itemEvents(app, fifth.id)).map((e) => e.text).join("\n")).toContain(`引用的材料 ${entry.id} 的分享条目已撤销`);
  expect((await itemEvents(app, fourth.id)).map((e) => e.text).join("\n")).toContain(`引用的材料 ${elsewhere.id} 是分享到别的空间的条目`);
  // Restricted by hand: the space's readers would not read it, so nothing moves.
  const live = await share();
  await setVisibility(app, original.id, "restricted");
  const sixth = await cites("受限的原件", [`src:${live.id}#L1`]);
  expect((await joinLine(app, line.id, sixth.id, { basis: "同一件事", actor: "user" })).mode).toBe("linked");
  expect((await itemEvents(app, sixth.id)).map((e) => e.text).join("\n")).toContain(`引用的材料 ${live.id} 只对部分人开放`);
});
