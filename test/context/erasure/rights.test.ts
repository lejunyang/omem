import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { goOn } from "../../../src/context/erasure/service.ts";
import { moveSource } from "../../../src/context/sources/intake/archive.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { discussion } from "../../../src/loops/rules/context.ts";
import { testRule } from "../../../src/loops/rules/engine.ts";
import { sourceMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { testApp } from "../../helpers.ts";
import { capture, lin, message, wang } from "./fixture.ts";

describe("谁能删什么", async () => {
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
  const tokens = new Map(await seqMap(["mei", "lin", "boss"], async (id) => [id, await createApiToken(app, id)]));
  const call = (user: string, method: "GET" | "POST" | "DELETE", url: string, payload?: Record<string, unknown>) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${tokens.get(user)}` }, payload });
  let n = 0;
  /** A document of the team's space, collected by \`by\`. */
  const doc = async (by: string | null, text = `第 ${++n} 篇：接口怎么分页、怎么排序`) => (await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `https://tenant.larkoffice.com/docx/d${++n}`, title: `文档 ${n}`, text, meta: { documentId: `d${n}`, ...(by ? { capturedBy: by } : {}) } })).id;
  const audits = (action: string) => all<{ actor: string; target: string; detail: string }>(app.db, "select actor, target, detail from audit_events where action = ? order by id", action);
  const scope = (...ids: string[]) => ({ scope: { kind: "sources", sources: ids.map((id) => ({ id })) } });

  it("聊天按行删除不截断长选区，范围写错不能变成整份删除", async () => {
    const text = "第一行" + "\n".repeat(20_001) + "最后一行";
    const { id } = await upsertSource(app, { spaceId: personalSpaceId("mei"), kind: "chat", uri: "chat:archive", title: "归档聊天", text });
    const request = (range: { from?: number; to?: number; chat?: true }) => ({
      scope: { kind: "sources", sources: [{ id, ...range }] },
    });
    const see = (range: Parameters<typeof request>[0]) => call("mei", "POST", "/api/erasures/preview", request(range));
    expect((await see({ from: 1, to: 20_002 })).json().targets).toMatchObject([{ id, lines: 20_002 }]);
    expect((await see({ from: 1 })).json().targets).toMatchObject([{ id, lines: 1 }]);
    for (const range of [{ to: 2 }, { from: 3, to: 1 }, { from: 1, chat: true as const }, { from: 20_003 }]) {
      expect((await see(range)).statusCode).toBe(400);
      expect((await call("mei", "POST", "/api/erasures", request(range))).statusCode).toBe(400);
    }
    const month = await upsertSource(app, { spaceId: personalSpaceId("mei"), kind: "chat", uri: "chat:archive@2026-01", title: "上个月", text: "上个月的一行" });
    for (const whole of [{ id }, { id, chat: true }, { id: month.id, chat: true }]) {
      const part = { id, from: 1 };
      for (const sources of [[whole, part], [part, whole]]) {
        const body = { scope: { kind: "sources", sources } };
        expect((await call("mei", "POST", "/api/erasures/preview", body)).statusCode).toBe(400);
        expect((await call("mei", "POST", "/api/erasures", body)).statusCode).toBe(400);
      }
    }
    const document = await doc("mei");
    expect((await call("mei", "POST", "/api/erasures/preview", { scope: { kind: "sources", sources: [{ id: document, from: 1 }] } })).statusCode).toBe(400);
    expect(await one(app.db, "select deleted_at, text from sources where id = ?", id)).toEqual({ deleted_at: null, text });
  });

  it("成员只能删自己采的；别人采的返回要申请，一处都没动", async () => {
    const hers = await doc("lin"), mine = await doc("mei"), bots = await doc(null);
    const p = (await call("mei", "POST", "/api/erasures/preview", scope(hers, mine, bots))).json();
    expect(p.targets.map((t: { id: string }) => t.id)).toEqual([mine]);
    expect(p.apply.map((t: { id: string }) => t.id).sort()).toEqual([bots, hers].sort());
    const refused = await call("mei", "POST", "/api/erasures", scope(hers));
    expect([refused.statusCode, refused.json().error]).toEqual([403, expect.stringContaining("申请")]);
    const single = await call("mei", "DELETE", `/api/sources/${hers}`);
    expect([single.statusCode, single.json().error]).toEqual([403, expect.stringContaining("别人采进来的")]);
    for (const id of [hers, bots]) expect(await one(app.db, "select deleted_at from sources where id = ?", id)).toEqual({ deleted_at: null });
    expect((await call("mei", "DELETE", `/api/sources/${mine}`)).statusCode).toBe(200);
    expect((await audits("source.delete")).at(-1)).toMatchObject({ actor: "mei", target: `src:${mine}`, detail: expect.stringContaining('"as":"own"') });
  });

  it("自己文档归过去的、自己上传的能撤回；别人也在采的只撤自己那份", async () => {
    const filed = (await upsertSource(app, { spaceId: personalSpaceId("mei"), kind: "doc", uri: "https://tenant.larkoffice.com/docx/filed", title: "周会纪要", text: "周会定下来的三件事都写在这里", meta: { documentId: "filed", capturedBy: "mei" } })).id;
    await moveSource(app, filed, "proj", "讲的是项目 A", "ai", undefined, undefined, { member: "mei" });
    const pasted = (await call("mei", "POST", "/api/sources/text", { space: "proj", title: "贴的", text: "随手贴的一段说明文字", ingest: false })).json().id;
    const both = await doc("mei");
    await run(app.db, "insert into source_viewers(source_id, user_id, evidence, at) values(?, 'lin', 'doc-import', ?)", both, now());
    const p = (await call("mei", "POST", "/api/erasures/preview", scope(filed, pasted, both))).json();
    expect(p.targets.map((t: { id: string }) => t.id).sort()).toEqual([filed, pasted].sort());
    expect(p.withdraw.map((t: { id: string }) => t.id)).toEqual([both]);
    const r = await call("mei", "POST", "/api/erasures", { ...scope(filed, pasted, both), now: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(await one(app.db, "select deleted_at from sources where id = ?", both)).toEqual({ deleted_at: null });
    expect((await call("mei", "GET", "/api/capture-blocks")).json().items.map((b: { spaceId: string }) => b.spaceId)).toEqual([personalSpaceId("mei"), personalSpaceId("mei")]);
  });

  it("空间管理者能删，要写原因，记进审计；别人个人空间里写出来的不碰也不露标题", async () => {
    const id = await doc("lin"), ref = `src:${id}#L1`;
    const team = await remember(app, { spaceId: "proj", kind: "fact", subject: "分页规则", content: "接口按游标分页", sourceRefs: [ref], userId: "lin" });
    const private_ = await remember(app, { spaceId: personalSpaceId("lin"), kind: "fact", subject: "小林自己的打算", content: "分页那块我想自己先写", sourceRefs: [ref], userId: "lin" });
    const p = (await call("boss", "POST", "/api/erasures/preview", scope(id))).json();
    expect(p).toMatchObject({ needsReason: true, only: [expect.objectContaining({ id: team.id })] });
    expect(JSON.stringify(p)).not.toContain("小林自己的打算");
    expect(p.beyond).toContainEqual(expect.objectContaining({ what: "others", n: 1 }));
    expect((await call("boss", "POST", "/api/erasures", scope(id))).statusCode).toBe(400);
    const r = await call("boss", "POST", "/api/erasures", { ...scope(id), reason: "写错了项目，换成新的一篇", now: true });
    expect(r.statusCode, r.body).toBe(200);
    await goOn(app);
    expect((await audits("erasure.confirm")).at(-1)).toMatchObject({ actor: "boss", detail: expect.stringContaining("写错了项目") });
    expect((await audits("erasure.wiped")).at(-1)).toMatchObject({ actor: "boss" });
    expect(await one(app.db, "select content from memories where id = ?", team.id)).toEqual({ content: "这条内容已删除" });
    expect(await one(app.db, "select content from memories where id = ?", private_.id)).toEqual({ content: "分页那块我想自己先写" });
    // A manager's deletion is of the team's copy: what he collects for himself goes on.
    expect(await one(app.db, "select space_id from capture_blocks where user_id = 'boss'")).toEqual({ space_id: "proj" });
  });

  it("成员个人空间里的只有他自己能删，实例主人看得到也删不了", async () => {
    const id = (await upsertSource(app, { spaceId: personalSpaceId("mei"), kind: "doc", uri: "https://tenant.larkoffice.com/docx/hers", title: "小梅的笔记", text: "小梅自己空间里的一段笔记", meta: { documentId: "hers" } })).id;
    const owner = { authorization: `Bearer ${await createApiToken(app, "owner")}` };
    expect((await server.inject({ method: "GET", url: `/api/sources/${id}`, headers: owner })).statusCode).toBe(200);
    const single = await server.inject({ method: "DELETE", url: `/api/sources/${id}`, headers: owner });
    expect([single.statusCode, single.json().error]).toEqual([403, expect.stringContaining("只有他自己能删")]);
    expect((await server.inject({ method: "POST", url: "/api/erasures", headers: owner, payload: { ...scope(id), reason: "清理" } })).statusCode).toBe(403);
    expect(await one(app.db, "select deleted_at from sources where id = ?", id)).toEqual({ deleted_at: null });
    expect((await call("mei", "DELETE", `/api/sources/${id}`)).statusCode).toBe(200);
  });

  it("别人看不到、动不了这次删除和“别再收”", async () => {
    const id = (await upsertSource(app, { spaceId: personalSpaceId("mei"), kind: "doc", uri: "https://tenant.larkoffice.com/docx/own", title: "个人", text: "只有自己看的一段文字", meta: { documentId: "own" } })).id;
    const e = (await call("mei", "POST", "/api/erasures", scope(id))).json();
    for (const user of ["lin", "boss"]) {
      expect((await call(user, "GET", `/api/erasures/${e.id}`)).statusCode).toBe(404);
      expect((await call(user, "POST", `/api/erasures/${e.id}/undo`)).statusCode).toBe(404);
      expect((await call(user, "POST", "/api/erasures/preview", scope(id))).statusCode).toBe(404);
    }
    const block = (await call("mei", "GET", "/api/capture-blocks")).json().items.find((b: { erasureId: string }) => b.erasureId === e.id);
    expect((await call("lin", "DELETE", `/api/capture-blocks/${block.id}`)).statusCode).toBe(404);
    expect((await call("mei", "POST", `/api/erasures/${e.id}/undo`)).json()).toMatchObject({ status: "restored" });
    expect((await call("mei", "GET", `/api/sources/${id}`)).json().text).toBe("只有自己看的一段文字");
    expect((await call("mei", "GET", "/api/erasures")).json().items[0]).toMatchObject({ id: e.id, status: "restored" });
  });

  it("所有副本都删了的消息，引文、规则试跑和前后文都不再给", async () => {
    app.config.members.ownerSeesPersonal = true;
    const quoted = message("oc_rules", "q1", "报销单退回来了，金额写错", wang), at = Date.now() - 60_000;
    const chat = (await capture(app, "owner", "oc_rules", [{ ...quoted, create_time: new Date(at).toISOString() }], "group", "personal")).id!;
    const reply = (await capture(app, "owner", "oc_other", [message("oc_other", "q2", "金额改好了", lin)], "group", "personal")).id!;
    await run(app.db, "update lark_messages set parent_id = 'om_q1' where message_id = 'om_q2'");
    const rule = { name: "试", description: "提到金额", conditions: { field: "message.text", op: "contains", value: "金额" }, judge: "code", actions: [{ type: "notify", urgent: false }] };
    const tried = async () => JSON.stringify(await testRule(app, "owner", rule as never, { chatId: "oc_rules", days: 1 }));
    const around = async () => (await discussion(app, { at: new Date().toISOString(), chat: { id: "oc_rules", name: "", kind: "group" }, message: { id: "om_x" } } as never)).map((m) => m.text);
    expect(JSON.stringify((await sourceMessages(app, reply)).quoted)).toContain("金额写错");
    expect(await tried()).toContain("金额写错");
    expect(await around()).toEqual(["报销单退回来了，金额写错"]);
    await deleteSource(app, chat);
    expect((await sourceMessages(app, reply)).quoted).toEqual({});
    expect(await tried()).not.toContain("金额写错");
    expect(await around()).toEqual([]);
  });
});
