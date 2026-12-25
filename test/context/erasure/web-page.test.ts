import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { callTool } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { newId, now } from "../../../src/core/util.ts";
import { goOn } from "../../../src/context/erasure/service.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/pages/storage.ts";
import { testApp } from "../../helpers.ts";
import { capture, lin, mei, message, textOf, wang } from "./fixture.ts";

/** 删除的页面和助手的工具要的那几样：重算影响、整个会话和别的一起选、名字、“别再收”一行一次、给链接不动手。 */
describe("删除的页面", async () => {
  const app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  app.config.webUrl = "https://omem.example.com";
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await goOn(app);
    await server.close();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  await createSpace(app, { id: "proj", name: "项目 A" });
  for (const [id, name, role] of [["mei", "小梅", "editor"], ["lin", "小林", "editor"], ["boss", "小王", "manager"]] as const) { await createUser(app, { id, name }); await addMember(app, "proj", id, role); }
  const space = personalSpaceId("mei"), tokens = new Map(await seqMap(["mei", "lin", "boss", "owner"], async (id) => [id, await createApiToken(app, id)]));
  const call = async (user: string, method: "GET" | "POST" | "DELETE", url: string, payload?: Record<string, unknown>) => {
    const r = await server.inject({ method, url, headers: { authorization: `Bearer ${tokens.get(user)}` }, payload });
    return { status: r.statusCode, body: r.json() };
  };
  const doc = async (spaceId: string, n: number, by: string, text = `第 ${n} 份的正文，写着这份自己的事`) => (await upsertSource(app, { spaceId, kind: "doc", uri: `https://tenant.larkoffice.com/docx/w${n}`, title: `文档 ${n}`, text, meta: { documentId: `w${n}`, capturedBy: by } })).id;

  it("取消勾选一份材料，由它写出来的跟着重算", async () => {
    const a = await doc(space, 1, "mei"), b = await doc(space, 2, "mei");
    const both = await remember(app, { spaceId: space, kind: "fact", subject: "两份都说了", content: "两份文档都写着周四发布", sourceRefs: [`src:${a}`, `src:${b}`], userId: "mei" });
    const scope = { kind: "sources", sources: [{ id: a }, { id: b }] };
    const all = (await call("mei", "POST", "/api/erasures/preview", { scope })).body;
    expect(all.only.map((x: { id: string }) => x.id)).toEqual([both.id]);
    const less = (await call("mei", "POST", "/api/erasures/preview", { scope, except: [`source:${b}`] })).body;
    expect([less.targets.map((x: { id: string }) => x.id), less.only, less.shared.map((x: { id: string }) => x.id)]).toEqual([[a], [], [both.id]]);
    // Read only: asking twice gives the same.
    expect((await call("mei", "POST", "/api/erasures/preview", { scope })).body).toEqual(all);
  });

  it("勾了一个会话和一份文档一起删：会话连同以前按月存的历史", async () => {
    await capture(app, "mei", "oc_wang", [message("oc_wang", "w1", "周末去看房，先别跟人说", wang)]);
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang' and space_id = ?", space))!.id;
    const month = (await upsertSource(app, { spaceId: space, kind: "chat", uri: "lark:oc_wang@2026-11", title: "小王（2026-11）", text: "[2026-11-02 02:00] 小王: 上个月说的 (om_w0)", meta: { chatId: "oc_wang", month: "2026-11", chatKind: "p2p" } })).id;
    const d = await doc(space, 3, "mei");
    const ids = async (chatWhole: boolean) => (await call("mei", "POST", "/api/erasures/preview", { scope: { kind: "sources", sources: [{ id: chat, ...(chatWhole ? { chat: true } : {}) }, { id: d }] } })).body.targets.map((x: { id: string }) => x.id).sort();
    expect(await ids(true)).toEqual([chat, d, month].sort());
    expect(await ids(false)).toEqual([chat, d].sort());
  });

  it("材料页说得出归不归他删；实例主人和管理者都删不了别人个人空间里的", async () => {
    const own = await doc(space, 4, "mei"), team = await doc("proj", 5, "lin");
    const right = async (user: string, id: string) => (await call(user, "GET", `/api/sources/${id}`)).body.erase;
    expect([await right("mei", own), await right("lin", team), await right("mei", team), await right("boss", team)]).toEqual(["own", "own", "apply", "manage"]);
    app.config.members.ownerSeesPersonal = true;
    expect(await right("owner", own)).toBe("apply");
    app.config.members.ownerSeesPersonal = false;
    const seen = (await call("mei", "POST", "/api/erasures/preview", { scope: { kind: "sources", sources: [{ id: team }] } })).body;
    expect([seen.targets, seen.apply.map((x: { id: string }) => x.id), seen.needsReason]).toEqual([[], [team], false]);
    expect((await call("boss", "POST", "/api/erasures/preview", { scope: { kind: "sources", sources: [{ id: team }] } })).body.needsReason).toBe(true);
  });

  it("回执和列表认得出是哪次：能反悔时有名字，留着重写的页面一直有，擦掉的没有；别人看不到", async () => {
    const d = await doc(space, 6, "mei", "搬家定在下个月初八，先不说"), rest = await doc(space, 7, "mei", "值班两周一轮，周一交接");
    await writePage(app, space, "duty", { meta: { title: "值班怎么排" }, body: `搬家定在下个月初八。[文档](src:${d}#L1)\n\n值班两周一轮。[文档](src:${rest}#L1)` });
    await writePage(app, space, "move", { meta: { title: "搬家的事" }, body: `搬家定在下个月初八。[文档](src:${d}#L1)` });
    const e = (await call("mei", "POST", "/api/erasures", { scope: { kind: "sources", sources: [{ id: d }] } })).body;
    expect(e.what).toEqual({ sources: 1, lines: 0, withdrawn: 0, titles: ["文档 6"] });
    const titles = (x: { items: { kind: string; class: string; title: string | null }[] }) => Object.fromEntries(x.items.filter((i) => i.kind !== "file").map((i) => [`${i.kind}/${i.class}`, i.title]));
    expect(titles(e)).toEqual({ "source/target": "文档 6", "page/shared": "值班怎么排", "page/only": "搬家的事" });
    expect((await call("lin", "GET", `/api/erasures/${e.id}`)).status).toBe(404);
    expect((await call("lin", "GET", "/api/erasures")).body.items).toEqual([]);
    const wiped = (await call("mei", "POST", `/api/erasures/${e.id}/now`)).body;
    expect(titles(wiped)).toEqual({ "source/target": null, "page/shared": "值班怎么排", "page/only": null });
    expect(wiped.what.titles).toEqual([]);
  });

  it("“别再收”：一次从一个会话里删的几条是一行，还能反悔时不能解除，解除是一起解除", async () => {
    await capture(app, "mei", "oc_group", [message("oc_group", "g1", "先说正事", wang), message("oc_group", "g2", "体检报告出来了，有点问题", mei), message("oc_group", "g3", "具体是血糖高", mei), message("oc_group", "g4", "那先别来了", lin)], "group");
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_group' and space_id = ?", space))!.id;
    const e = (await call("mei", "POST", "/api/erasures", { scope: { kind: "messages", source: chat, messages: ["om_g2", "om_g3"] } })).body;
    expect(e.what).toMatchObject({ sources: 1, lines: 2, titles: ["项目 A 群"] });
    const mine = async () => (await call("mei", "GET", "/api/capture-blocks")).body.items.filter((b: { erasureId: string }) => b.erasureId === e.id);
    const [b, ...others] = await mine();
    expect([others, b]).toEqual([[], expect.objectContaining({ kind: "message", n: 2, hidden: true, title: "项目 A 群", sourceKind: "chat" })]);
    expect(await call("mei", "DELETE", `/api/capture-blocks/${b.id}`)).toMatchObject({ status: 409, body: { error: expect.stringContaining("先反悔") } });
    await call("mei", "POST", `/api/erasures/${e.id}/now`);
    await goOn(app);
    expect((await mine())[0].hidden).toBe(false);
    expect((await call("mei", "DELETE", `/api/capture-blocks/${b.id}`)).status).toBe(200);
    expect(await mine()).toEqual([]);
    expect(await one(app.db, "select count(*) n from capture_blocks where erasure_id = ? and lifted_at is null", e.id)).toEqual({ n: 0 });
  });

  it("申请：同意和不同意写的那一句，提的人都看得到", async () => {
    const a = await doc("proj", 8, "lin", "小梅负责接口"), b = await doc("proj", 9, "lin", "小梅负责联调");
    const ask = async (id: string) => (await call("mei", "POST", "/api/proposals", { kind: "erase-request", input: { source: id, reason: "写错人了" } })).body;
    const answer = (p: { ref: { id: string }; version: string }, action: string, note: string) => call("boss", "POST", `/api/proposals/erase-request/${p.ref.id}/decide`, { version: p.version, action, note });
    const seen = async (p: { ref: { id: string } }) => (await call("mei", "GET", `/api/proposals/erase-request/${p.ref.id}`)).body.diff;
    const yes = await ask(a), no = await ask(b);
    expect((await seen(yes)).map((r: { label: string }) => r.label)).toEqual(["材料", "理由", "会影响"]);
    expect((await answer(yes, "adopt", "删了，换了一份新的")).status).toBe(200);
    expect((await answer(no, "reject", "分工要留着")).status).toBe(200);
    expect(await seen(yes)).toContainEqual({ label: "答复", before: null, after: "删了，换了一份新的" });
    expect(await seen(no)).toContainEqual({ label: "答复", before: null, after: "分工要留着" });
    expect(await one(app.db, "select body from notifications where user_id = 'mei' and body like '%换了一份%'")).toBeTruthy();
  });

  it("助手只列范围、给链接，不动手；群里的不听", async () => {
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang' and space_id = ?", space))!.id, was = await textOf(app, chat);
    const asked = async (settings: object, external: string | null) => {
      const c = newId("c"), r = newId("r");
      await run(app.db, "insert into conversations(id, user_id, space_id, title, channel, external_id, settings, created_at, updated_at) values(?, 'mei', ?, '', 'lark', ?, ?, ?, ?)", c, space, external, JSON.stringify(settings), now(), now());
      await run(app.db, "insert into runs(id, kind, space_id, status, title, input, user_id, created_at) values(?, 'ask', ?, 'running', '', ?, 'mei', ?)", r, space, JSON.stringify({ conversationId: c, userId: "mei" }), now());
      return { app, spaces: [space, "proj"], defaultSpace: space, runId: r, userId: "mei", role: "assistant" } as never;
    };
    const alone = await asked({ group: false }, "oc_bot"), group = await asked({ group: true }, "oc_group");
    const day = { from: "2026-12-01T00:00:00+08:00", to: "2026-12-02T00:00:00+08:00" };
    const find = async (ctx: never, args: object) => (await callTool(ctx, "find_to_delete", args as Record<string, unknown>)).text;
    const said = await find(alone, { person: "小王", ...day });
    expect(said).toContain("「小王」里 1 条");
    expect(said).toContain("还没有删");
    const link = /https:\/\/omem\.example\.com\/#\/erase\?(\S+)/.exec(said)![1];
    expect(Object.fromEntries(new URLSearchParams(link))).toEqual({ chat, from: "2026-11-30T16:00:00.000Z", to: "2026-12-01T16:00:00.000Z" });
    expect(await find(alone, { source: chat })).toContain(`#/erase?src=${chat}%3Aall`);
    await expect(find(alone, { person: "没有这个人", ...day })).resolves.toContain("没有收过");
    await expect(find(group, { person: "小王", ...day })).resolves.toContain("群里说的不听");
    expect(await textOf(app, chat)).toBe(was);
    expect(await one(app.db, "select count(*) n from erasures where scope like ?", `%${chat}%`)).toEqual({ n: 0 });
  });
});
