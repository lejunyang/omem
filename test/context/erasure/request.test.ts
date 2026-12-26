import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { goOn } from "../../../src/context/erasure/service.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";
import { capture, lin, mei, message, textOf, wang } from "./fixture.ts";

describe("申请删别人采的", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await goOn(app);
    await server.close();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  await createSpace(app, { id: "proj", name: "项目 A" });
  for (const [id, name, role] of [["mei", "小梅", "editor"], ["lin", "小林", "editor"], ["boss", "小王", "manager"]] as const) { await createUser(app, { id, name }); await addMember(app, "proj", id, role); }
  await run(app.db, "insert into identities(channel, external_id, user_id, created_at, display) values('lark', ?, 'mei', ?, '小梅')", mei.id, now());
  const tokens = new Map(await seqMap(["mei", "lin", "boss"], async (id) => [id, await createApiToken(app, id)]));
  const call = async (user: string, method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => {
    const r = await server.inject({ method, url, headers: { authorization: `Bearer ${tokens.get(user)}` }, payload });
    return { status: r.statusCode, body: r.json() };
  };
  const ask = (user: string, source: string, reason = "那段是私下说的", more = {}) => call(user, "POST", "/api/proposals", { kind: "erase-request", input: { source, reason, ...more } });
  const decide = (user: string, p: { ref: { id: string }; version: string }, action: string, note = "") => call(user, "POST", `/api/proposals/erase-request/${p.ref.id}/decide`, { version: p.version, action, note });
  const doc = async (n: number, text: string) => (await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `https://tenant.larkoffice.com/docx/r${n}`, title: `第 ${n} 次周会的纪要`, text, meta: { documentId: `r${n}`, capturedBy: "lin" } })).id;
  await capture(app, "lin", "oc_proj", [message("oc_proj", "p1", "周四之前给初稿", wang), message("oc_proj", "p2", "我下周请假做手术，别往外说", mei), message("oc_proj", "p3", "好，注意休息", lin), message("oc_proj", "p4", "初稿我来写", mei)], "group", "proj");
  const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_proj'"))!.id;

  it("里面有他说的话、或者写到他，写了理由，才能提；能直接删的不用申请", async () => {
    const about = await doc(1, "小梅负责接口\n小林负责页面"), other = await doc(2, "接口怎么分页、怎么排序");
    const mine = (await upsertSource(app, { spaceId: personalSpaceId("mei"), kind: "note", uri: "note/mine", title: "我的", text: "小梅自己记的" })).id;
    expect(await ask("mei", other)).toMatchObject({ status: 403, body: { error: expect.stringContaining("写到你") } });
    expect(await ask("mei", mine)).toMatchObject({ status: 400, body: { error: expect.stringContaining("直接删") } });
    expect((await ask("mei", about, " ")).status).toBe(400);
    expect((await ask("lin", mine)).status).toBe(404);
    const p = await ask("mei", about);
    expect(p).toMatchObject({ status: 200, body: { state: "pending" } });
    expect(await ask("mei", about)).toMatchObject({ status: 409, body: { error: expect.stringContaining("已经申请过") } });
    // Whoever can only read the space neither sees nor decides it.
    expect((await call("lin", "GET", `/api/proposals/erase-request/${p.body.ref.id}`)).status).toBe(404);
  });

  it("管理者看得到哪份材料、哪几行、理由和影响；同意就照管理者的权限删，和直接删是同一套", async () => {
    await remember(app, { spaceId: "proj", kind: "fact", subject: "小梅请假", content: "小梅下周请假", sourceRefs: [`src:${chat}#L2`], userId: "lin" });
    const p = (await ask("mei", chat, "手术的事不想留着", { lines: [2, 2] })).body;
    const seen = (await call("boss", "GET", `/api/proposals/erase-request/${p.ref.id}`)).body;
    expect(seen.actions).toEqual(["adopt", "reject"]);
    const diff = JSON.stringify(seen.diff);
    for (const part of ["项目 A", "L2", "手术的事不想留着", "只靠它写的 1 处"]) expect(diff).toContain(part);
    const waiting = (await call("boss", "GET", "/api/proposals?kind=erase-request&state=pending")).body.entries.map((x: { ref: { id: string } }) => x.ref.id);
    expect(waiting).toContain(p.ref.id);
    expect(await decide("boss", p, "adopt")).toMatchObject({ status: 200, body: { state: "applied", resultRefs: [expect.stringMatching(/^erasure:er/)] } });
    await goOn(app);
    expect((await textOf(app, chat)).split("\n")[1]).toBe("这条内容已删除 (om_p2)");
    expect((await textOf(app, chat)).split("\n")[3]).toContain("初稿我来写");
    expect(await one(app.db, "select content from memories where subject = '' and space_id = 'proj'")).toEqual({ content: "这条内容已删除" });
    expect(await one(app.db, "select user_id, reason, status from erasures order by hidden_at desc limit 1")).toEqual({ user_id: "boss", reason: "小梅申请：手术的事不想留着", status: "hidden" });
    expect(await one(app.db, "select title from notifications where user_id = 'mei' order by at desc limit 1")).toMatchObject({ title: expect.stringContaining("已采纳") });
    // The manager can still take it back within the day.
    const [erasure] = (await call("boss", "GET", "/api/erasures")).body.items;
    expect(erasure.canUndo).toBe(true);
  });

  it("不同意要写原因，申请的人看得到；内容没变不能再提，变了可以", async () => {
    const about = await doc(3, "小梅负责接口");
    const p = (await ask("mei", about)).body;
    expect(await decide("boss", p, "reject")).toMatchObject({ status: 400, body: { error: expect.stringContaining("写上原因") } });
    expect((await call("boss", "GET", `/api/proposals/erase-request/${p.ref.id}`)).body.proposal.state).toBe("pending");
    expect(await decide("boss", p, "reject", "这份是项目分工，要留着")).toMatchObject({ status: 200, body: { state: "rejected" } });
    expect(await one(app.db, "select body from notifications where user_id = 'mei' order by at desc limit 1")).toMatchObject({ body: expect.stringContaining("项目分工，要留着") });
    expect(await one(app.db, "select deleted_at from sources where id = ?", about)).toEqual({ deleted_at: null });
    expect(await ask("mei", about)).toMatchObject({ status: 409, body: { error: expect.stringContaining("不能再提") } });
    await doc(3, "小梅负责接口和联调");
    expect((await ask("mei", about)).status).toBe(200);
  });

  it("别人个人空间里的，只交给那个人决定，管理者和实例主人都不行", async () => {
    app.config.members.ownerSeesPersonal = true;
    const id = (await upsertSource(app, { spaceId: personalSpaceId("lin"), kind: "doc", uri: "https://tenant.larkoffice.com/docx/lin", title: "小林的笔记", text: "本人说过下周出差", meta: { documentId: "lin" } })).id;
    await run(app.db, "update users set name = '本人' where id = 'owner'");
    const owner = { authorization: `Bearer ${await createApiToken(app, "owner")}` };
    const r = await server.inject({ method: "POST", url: "/api/proposals", headers: owner, payload: { kind: "erase-request", input: { source: id, reason: "出差的事先别记" } } });
    expect(r.statusCode, r.body).toBe(200);
    const p = r.json();
    expect(p.to).toEqual({ level: "personal", userId: "lin", spaceId: personalSpaceId("lin") });
    expect((await call("boss", "GET", `/api/proposals/erase-request/${p.ref.id}`)).status).toBe(404);
    expect(await decide("lin", p, "adopt")).toMatchObject({ status: 200, body: { state: "applied" } });
    expect(await one(app.db, "select user_id from erasures order by hidden_at desc, id desc limit 1")).toEqual({ user_id: "lin" });
    expect(await all(app.db, "select 1 from sources where id = ? and deleted_at is null", id)).toEqual([]);
  });
});
