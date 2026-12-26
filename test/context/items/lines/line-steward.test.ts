// 共同的线的代理负责人（docs/v2/loops/team-tracking.md 4.4）：能做主人能做的事；主人停用或离开空间时接手。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { sharedLinesDue } from "../../../../src/context/items/lines/heartbeat.ts";
import { addPerson, linePeople, setSteward } from "../../../../src/context/items/members/people.ts";
import { getItem, itemEvents, upsertItem, type Item } from "../../../../src/context/items/store.ts";
import { addNext } from "../../../../src/context/items/work/work-http.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, removeMember } from "../../../../src/core/users.ts";
import * as memberRunAi from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { getRun, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, line: Item;
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  for (const [id, name] of [["xw", "小王"], ["xl", "小林"], ["xz", "小周"], ["lead", "小郑"]]) {
    await createUser(app, { id, name });
    await addMember(app, "proj", id, id === "lead" ? "manager" : "contributor");
    for (const cap of ["work.view", "items.view"]) await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at)
      values(?,?,'space','proj','allow','0','owner','0')`, id, cap);
  }
  line = await upsertItem(app, undefined, { userId: "xw", kind: "line", spaceId: "proj", title: "项目 A 上线" }, "user");
  for (const id of ["xl", "xz"]) await addPerson(app, line.id, id, {}, "xw");
});
afterEach(async () => { vi.restoreAllMocks(); await app.events.emit("close"); app.db.close(); await new Promise<void>(r => setImmediate(r)); });

const steward = async () => (await linePeople(app, line.id)).find(p => p.steward)?.userId ?? null;
const notices = (user: string) => all<{ title: string; body: string }>(app.db, "select title,body from notifications where user_id=? order by at", user);

it("主人、代理和空间管理员能指定代理，一条线只有一位；角色写成“代理负责人”不算", async () => {
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const put = async (user: string, body: object) => (await server.inject({ method: "PUT", url: `/api/work/${line.id}/steward`,
      headers: { authorization: `Bearer ${await createApiToken(app, user, "test")}` }, payload: body })).statusCode;
    expect(await put("xl", { user: "xl", on: true })).toBe(403);
    expect((await server.inject({ method: "PATCH", url: `/api/work/${line.id}/people/xl`, headers: { authorization: `Bearer ${await createApiToken(app, "xl", "test")}` }, payload: { role: "代理负责人" } })).statusCode).toBe(200);
    expect(await steward()).toBeNull();
    expect((await server.inject({ method: "PUT", url: `/api/work/${line.id}/phase`, headers: { authorization: `Bearer ${await createApiToken(app, "xl", "test")}` }, payload: { phase: "watching" } })).statusCode).toBe(403);
    expect(await put("xw", { user: "xw", on: true })).toBe(400);
    expect(await put("xw", { user: "xl", on: true })).toBe(200);
    expect(await steward()).toBe("xl");
    expect(await put("lead", { user: "xz", on: true })).toBe(200);
    expect((await linePeople(app, line.id)).filter(p => p.steward).map(p => p.userId)).toEqual(["xz"]);
    expect(await put("xl", { user: "xl", on: true })).toBe(403);
    expect(await put("xz", { user: "xz", on: false })).toBe(200);
    expect(await steward()).toBeNull();
    expect((await all<{ actor: string }>(app.db, "select actor from audit_events where action='line.steward' order by id")).map(r => r.actor)).toEqual(["xw", "lead", "xz"]);
  } finally { await server.close(); }
});

it("代理改线的设置、目标和阶段，加人、定下一步，用他自己的账号去做；别的跟进人都不行，线下别人的事项也不归代理改", async () => {
  vi.spyOn(memberRunAi, "routineUseProblem").mockResolvedValue(null);
  const child = await upsertItem(app, undefined, { userId: "xz", spaceId: "proj", title: "写用例" }, "user");
  await run(app.db, "update items set parent_id=? where id=?", line.id, child.id);
  await setSteward(app, line.id, "xl", true, "xw");
  const next = await addNext(app, line.id, "xw", { text: "核对回归清单" });
  await createUser(app, { id: "new", name: "小吴" });
  await addMember(app, "proj", "new", "contributor");
  await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('new','work.view','space','proj','allow','0','owner','0')`);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const call = async (user: string, method: "PUT" | "POST" | "PATCH", url: string, payload: object) => (await server.inject({ method, url,
      headers: { authorization: `Bearer ${await createApiToken(app, user, "test")}` }, payload }));
    const requests = [
      ["PUT", `/api/lines/${line.id}/settings`, { ask: false }],
      ["PATCH", `/api/items/${line.id}`, { detail: "周五上线" }],
      ["POST", `/api/work/${line.id}/people`, { user: "new" }],
      ["PATCH", `/api/work/${line.id}/people/xz`, { role: "测试" }],
      ["POST", `/api/work/${line.id}/next`, { text: "排上线时间" }],
      ["PUT", `/api/item-next/${next.id}`, { status: "doing" }],
      ["POST", `/api/work/${line.id}/refresh`, {}],
      ["PUT", `/api/work/${line.id}/phase`, { phase: "watching" }],
    ] as const;
    for (const [method, url, body] of requests) expect((await call("xz", method, url, body)).statusCode, `小周 ${method} ${url}`).toBe(url.endsWith("/people/xz") ? 200 : 403);
    for (const [method, url, body] of requests) expect((await call("xl", method, url, body)).statusCode, `小林 ${method} ${url}`).toBe(200);
    expect(await getItem(app, line.id)).toMatchObject({ detail: "周五上线", phase: "watching", userId: "xw" });
    const started = (await one<{ run_id: string }>(app.db, "select run_id from item_next where id=?", next.id))!.run_id;
    expect(await runUser(app, started)).toBe("xl");
    expect((await getRun(app, started)).input).toMatchObject({ assistantScope: { userId: "xl" } });
    // 看线是替这条线看，仍以主人的名义；代理只是点了“更新”。
    const look = (await one<{ id: string }>(app.db, "select id from runs where json_extract(input,'$.lineState')=?", line.id))!.id;
    expect(await runUser(app, look)).toBe("xw");
    expect((await call("xl", "PATCH", `/api/items/${child.id}`, { detail: "改别人的" })).statusCode).toBe(403);
    expect((await call("xl", "PUT", `/api/work/${line.id}/owner`, { user: "xl" })).statusCode).toBe(403);
    const page = (await server.inject({ url: `/api/work/${line.id}`, headers: { authorization: `Bearer ${await createApiToken(app, "xl", "test")}` } })).json();
    expect(page).toMatchObject({ mine: false, can: { edit: true, operate: true }, people: { can: { manage: true, steward: true, owner: false } } });
  } finally { await server.close(); }
}, 60_000);

it.each(["停用", "离开空间"])("主人%s时代理自动接手成为主人，告诉空间管理者和接手的人，只一次", async how => {
  await setSteward(app, line.id, "xl", true, "xw");
  await sharedLinesDue(app);
  expect((await getItem(app, line.id)).userId).toBe("xw");
  if (how === "停用") await run(app.db, "update users set disabled_at='2026-12-01' where id='xw'");
  else await removeMember(app, "proj", "xw");
  await sharedLinesDue(app);
  await sharedLinesDue(app);
  expect((await getItem(app, line.id)).userId).toBe("xl");
  expect((await linePeople(app, line.id)).find(p => p.userId === "xl")).toMatchObject({ owner: true, steward: false });
  for (const user of ["lead", "xl"]) expect((await notices(user)).map(n => n.title), user).toEqual(["「项目 A 上线」的主人换成了小林"]);
  expect(await notices("xz")).toEqual([]);
  expect((await itemEvents(app, line.id)).at(-1)).toMatchObject({ actor: "host", text: expect.stringContaining("由代理负责人小林接手") });
});

it("没有代理时只告诉空间管理者一次；管理者随后指定一位，下次巡检由他接手", async () => {
  await run(app.db, "update users set disabled_at='2026-12-01' where id='xw'");
  await sharedLinesDue(app);
  await sharedLinesDue(app);
  expect((await getItem(app, line.id)).userId).toBe("xw");
  expect(await notices("lead")).toEqual([{ title: "「项目 A 上线」没有主人了", body: expect.stringContaining("指定一位代理负责人") }]);
  expect([...await notices("xl"), ...await notices("xz")]).toEqual([]);
  await setSteward(app, line.id, "xz", true, "lead");
  await sharedLinesDue(app);
  expect((await getItem(app, line.id)).userId).toBe("xz");
});
