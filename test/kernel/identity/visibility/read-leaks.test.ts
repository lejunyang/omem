import { seqMap } from "../../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { setRange } from "../../../../src/context/shared/range.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { deleteSource, getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { replayRule, testRule } from "../../../../src/loops/rules/engine.ts";
import { testApp } from "../../../helpers.ts";

// Material that must not be read any more, or by this person: each case also checks what still works.
describe("读取越界", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await server.close();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const member = (await createUser(app, { id: "reader", name: "小林" })).id;
  const admin = (await createUser(app, { id: "manager", name: "小王", role: "admin" })).id;
  const team = (await createSpace(app, { id: "shared", name: "项目 A" })).id;
  const tokens = new Map(await seqMap(["owner", admin], async (id) => [id, await createApiToken(app, id)]));
  const call = (method: "GET" | "POST", url: string, user = "owner", payload?: Record<string, unknown>) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${tokens.get(user)}` }, payload });

  let n = 0;
  /** A captured chat filed in `space`, with one message saying `text`. */
  async function chat(space: string, text: string) {
    const chatId = `oc_case${++n}`;
    const source = await upsertSource(app, { spaceId: space, kind: "chat", uri: `lark:${chatId}`, title: text, text: `小林：${text}` });
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,source_id,line,resources,reactions,mentions) values(?,?,?,?,?,?,?,?,1,?,?,?)",
      `om_case${n}`, chatId, "小林", "user", "text", text, Date.now() - 1000, source.id, "{}", "[]", "[]");
    return source.id;
  }
  await chat("personal", "退款：本人的会话");
  const theirs = await chat(personalSpaceId(member), "退款：成员的私聊");
  const teams = await chat(team, "退款：项目群");

  beforeEach(() => { app.config.members.ownerSeesPersonal = true; });

  it("删掉的聊天材料，消息接口不再给任何消息", async () => {
    const gone = await chat("personal", "撤下的内容");
    expect((await call("GET", `/api/sources/${gone}/messages`)).json().messages).toHaveLength(1);
    await deleteSource(app, gone);
    const after = await call("GET", `/api/sources/${gone}/messages`);
    expect(after.statusCode).toBe((await call("GET", `/api/sources/${gone}`)).statusCode);
    expect(after.json()).toEqual({ messages: [], quoted: {} });
    expect((await call("GET", `/api/sources/${teams}/messages`)).json().messages).toHaveLength(1);
  });

  it("归档预览、应用和归类不碰别人个人空间的材料", async () => {
    const own = personalSpaceId(member);
    for (const [url, payload] of [
      ["/api/archive/preview", { space: own }],
      ["/api/archive/apply", { space: own, entries: [] }],
      ["/api/archive/classify", { space: own, ids: [theirs] }],
    ] as const) {
      const r = await call("POST", url, admin, payload);
      expect(r.statusCode, url).toBe(403);
      expect(r.body, url).not.toContain("成员的私聊");
    }
    expect((await call("GET", `/api/sources/${theirs}/archive`, admin)).statusCode).toBe(404);

    const preview = await call("POST", "/api/archive/preview", admin, { space: team });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toContain("退款：项目群");
    expect((await call("POST", "/api/archive/apply", admin, { space: team, entries: [] })).statusCode).toBe(200);
    expect((await call("POST", "/api/archive/classify", admin, { space: team, ids: [teams] })).statusCode).toBe(200);
    expect((await call("GET", `/api/sources/${teams}/archive`, admin)).statusCode).toBe(200);
    // The switch on (the default): the owner still sees a member's personal space.
    expect((await call("POST", "/api/archive/preview", "owner", { space: own })).body).toContain("成员的私聊");
  });

  it("归位总览只列请求人读得到的材料，移回要两头的编辑权限", async () => {
    const filed = await chat("personal", "归过去的群"), waiting = await chat("personal", "还没定归属的群");
    await moveSource(app, filed, team, "讲的是项目 A", "ai");
    await run(app.db, "insert into source_routes(source_id,origin_space,mode,reason,verdict,suggested,pending) values(?,'personal','fallback','判断不了','unsure','[]',0) on conflict(source_id) do update set mode='fallback',verdict='unsure',suggested='[]',pending=0", waiting);
    const listed = async (user: string) => (await call("GET", "/api/archive/homing", user)).json();
    expect((await listed("owner")).undecided.map((u: { id: string }) => u.id)).toContain(waiting);
    const theirs = await listed(admin);
    expect(theirs.undecided).toEqual([]);
    // Filed in the team's space, it is theirs to read; taking it back into someone's personal space is not theirs to do.
    expect(theirs.moved.map((m: { sourceId: string }) => m.sourceId)).toEqual([filed]);
    expect((await call("POST", "/api/archive/homing/return", admin, { id: filed })).statusCode).toBe(403);
    expect((await getSource(app, filed)).spaceId).toBe(team);
    expect((await call("POST", "/api/archive/homing/return", "owner", { id: filed })).statusCode).toBe(200);
    expect((await getSource(app, filed)).spaceId).toBe("personal");
  });

  it("关掉看成员个人空间后，规则试跑和回放不列成员的私聊", async () => {
    const rule = { name: "退款提醒", description: "提到退款", trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "退款" }, judge: "code", actions: [{ type: "notify" }] } as const;
    const wider = { ...rule, conditions: { field: "message.text", op: "contains", value: "款" } } as const;
    const tried = async () => (await testRule(app, "owner", rule as never)).matches.map((m) => m.text).sort();
    const hits = async () => (await replayRule(app, "owner", rule as never, wider as never)).newHits;
    // A quoted parent is stored with no copy of its own: it goes by its chat. A chat filed nowhere has no space to go by.
    for (const [id, chatId, text] of [["om_quoted", "oc_case2", "退款：成员私聊里引用的"], ["om_loose", "oc_loose", "退款：没归档的会话"]])
      await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,resources,reactions,mentions) values(?,?,?,?,?,?,?,?,?,?)",
        id, chatId, "小林", "user", "text", text, Date.now() - 500, "{}", "[]", "[]");
    expect(await tried()).toEqual(["退款：成员的私聊", "退款：成员私聊里引用的", "退款：本人的会话", "退款：没归档的会话", "退款：项目群"].sort());
    expect(await hits()).toBe(5);
    // The member keeps the chat 仅私下: the owner is given none of it, whatever the instance lets them see.
    await setRange(app, member, "source", theirs, "private");
    expect(await tried()).toEqual(["退款：本人的会话", "退款：没归档的会话", "退款：项目群"].sort());
    expect(await hits()).toBe(3);
    await setRange(app, member, "source", theirs, "mine");
    expect(await hits()).toBe(5);
    app.config.members.ownerSeesPersonal = false;
    expect(await tried()).toEqual(["退款：本人的会话", "退款：没归档的会话", "退款：项目群"].sort());
    expect(await hits()).toBe(3);
  });
});
