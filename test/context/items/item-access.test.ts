import { upsertSource } from "../../../src/context/sources/store.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { run } from "../../../src/core/db.ts";
import { expect, it } from "vitest";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, removeMember } from "../../../src/core/users.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { saveReqs } from "../../../src/context/items/work/requirements.ts";
import { changeRange } from "../../../src/context/shared/range.ts";
import { getItem, itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

it("按事项归属和当前的空间授权列出、读取和修改事项", async () => {
  const app = await testApp();
  await createSpace(app, { id: "team", name: "共享项目" });
  await createSpace(app, { id: "other", name: "其他项目" });
  for (const id of ["a", "b"]) {
    await createUser(app, { id, name: id });
    await addMember(app, "team", id, "editor");
  }
  const headers = { authorization: `Bearer ${await createApiToken(app, "a", "test")}` };
  const server = await startServer(app, { port: 0, quiet: true });
  const create = (space?: string) => server.inject({ method: "POST", url: "/api/items", headers, payload: { title: "成员事项", space } });
  const list = async (query = "") => (await server.inject({ url: "/api/items" + query, headers })).json().map((i: { id: string }) => i.id);
  try {
    const mine = (await create("team")).json();
    expect(mine).toMatchObject({ userId: "a", spaceId: "team" });
    const personal = (await create()).json();
    expect(personal).toMatchObject({ userId: "a", spaceId: "personal-a" });
    for (const userId of ["owner", "b"]) {
      const other = await upsertItem(app, undefined, { title: "其他事项", userId, spaceId: "team" });
      const url = "/api/items/" + other.id;
      expect(await list()).not.toContain(other.id);
      for (const path of [url, url + "/flow", url + "/objects", "/api/metrics?item=" + other.id])
        expect((await server.inject({ url: path, headers })).statusCode).toBe(404);
      expect((await server.inject({ method: "PATCH", url, payload: { title: "改名" }, headers })).statusCode).toBe(403);
      expect((await server.inject({ url })).statusCode).toBe(200);
    }
    const candidate = await upsertItem(app, undefined, { title: "候选", spaceId: "team", userId: "b", status: "candidate" });
    for (const suffix of ["keep", "candidate"]) {
      expect((await server.inject({ method: "POST", url: `/api/items/${candidate.id}/${suffix}`, payload: { keep: true }, headers })).statusCode).toBe(403);
    }
    const line = await upsertItem(app, undefined, { kind: "line", title: "项目线", userId: "a", spaceId: "team" });
    const url = "/api/items/" + personal.id;
    expect((await server.inject({ method: "PATCH", url, payload: { parent: line.id }, headers })).statusCode).toBe(200);
    const chat = await upsertSource(app, { kind: "chat", uri: "demo:chat", title: "受限讨论", text: "讨论摘要", spaceId: "team" });
    const work = await upsertSource(app, { kind: "work", uri: "work/记录", title: "工作记录", text: "内容", spaceId: "team", meta: { links: { item: personal.id } } });
    await run(app.db, "insert into item_materials(item_id,kind,ref,label,added_by,created_at) values(?,'source',?,?,'user','2026-11-01')", personal.id, chat.id, "讨论");
    for (const src of [chat, work]) await setVisibility(app, src.id, "restricted");
    const detail = (await server.inject({ url, headers })).json();
    expect(detail.files).toEqual([]);
    expect(detail.materials).toEqual([]);
    await run(app.db, "insert into item_materials(item_id,kind,ref,label,added_by,created_at) values(?,'source','missing','旧材料','user','2026-11-01')", personal.id);
    expect((await server.inject({ url, headers })).json().materials).toEqual([]);
    expect((await server.inject({ url })).json().materials).toContainEqual(expect.objectContaining({ ref: "missing", missing: true }));
    expect(detail.places).toEqual([]);
    await addMember(app, "team", "a", "reader");
    expect((await server.inject({ method: "PATCH", url, payload: { parent: null, title: "改名" }, headers })).statusCode).toBe(403);
    expect((await server.inject({ url, headers })).json().item).toMatchObject({ parentId: line.id, title: personal.title });
    expect((await create("team")).statusCode).toBe(403);
    expect((await server.inject({ url: "/api/items/" + mine.id, headers })).statusCode).toBe(200);
    await removeMember(app, "team", "a");
    expect(await list("?space=team")).toEqual([]);
    expect(await list()).toEqual([personal.id]);
    expect((await server.inject({ url: "/api/items/" + mine.id, headers })).statusCode).toBe(404);
    for (const space of ["other", "personal-b"]) expect((await create(space)).statusCode).toBe(403);
    expect((await server.inject({ method: "PATCH", url: "/api/items/" + mine.id, payload: { title: "本人修改" } })).statusCode).toBe(200);

    // 收尾预览、提交用同一可见范围。成员的“仅私下”不能由管理员替他处理。
    const old = { kind: "reminder", remindAt: "2000-01-01T00:00:00Z" } as const;
    const hidden = await upsertItem(app, undefined, { ...old, title: "个人提醒", userId: "a", spaceId: "personal-a" });
    await changeRange(app, "a", "item", hidden.id, "private");
    const privateToo = await upsertItem(app, undefined, { ...old, title: "未勾选的个人提醒", userId: "a", spaceId: "personal-a" });
    await changeRange(app, "a", "item", privateToo.id, "private");
    const visible = await upsertItem(app, undefined, { ...old, title: "公开提醒", userId: "a", spaceId: "personal-a" });
    const finished = await upsertItem(app, undefined, { ...old, title: "已经办完" });
    const backlog = async (asMember = false) => (await server.inject({ url: "/api/items-expiry", ...(asMember && { headers }) })).json().backlog.map((i: { id: string }) => i.id);
    expect((await backlog(true)).sort()).toEqual([hidden.id, privateToo.id, visible.id].sort());
    expect((await backlog()).sort()).toEqual([finished.id, visible.id].sort());
    await upsertItem(app, finished.id, { status: "done" }, "user");
    const apply = async (keep: string[]) => (await server.inject({ method: "POST", url: "/api/items-expiry/backlog", payload: { keep } })).json();
    expect(await apply([finished.id, hidden.id])).toEqual({ expired: [visible.id] });
    expect((await getItem(app, finished.id)).status).toBe("done");
    expect((await getItem(app, privateToo.id)).status).toBe("open");
    expect((await getItem(app, hidden.id)).status).toBe("open");
    expect((await itemEvents(app, hidden.id)).some(e => e.text.includes("本人保留"))).toBe(false);
    expect(await apply([visible.id])).toEqual({ expired: [] });
    expect((await getItem(app, visible.id)).status).toBe("expired");

    // 需求详情也按事项的可见范围列出关联。
    const { keys } = await saveReqs(app, [{ op: "add", key: "page", title: "填报页面" }], { by: "user" },
      { canRead() {}, canWrite() {}, defaultSpace: "personal-a" });
    for (const item of [hidden, visible]) await addLocalMaterials(app, item.id, [{ kind: "req", ref: keys.page }], "a");
    const linked = async (asMember = false) => (await server.inject({ url: "/api/requirements/" + keys.page, ...(asMember && { headers }) })).json().items.map((i: { id: string }) => i.id);
    expect((await linked(true)).sort()).toEqual([hidden.id, visible.id].sort());
    expect(await linked()).toEqual([visible.id]);
  } finally { await server.close(); app.db.close(); }
});
