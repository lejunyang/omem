import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";

describe("精读判断方案接口", async () => {
  const app = testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await server.close();
    app.db.close();
  });
  const task = "ingest-precheck", url = "/api/ai/decision/plans";
  const chat = appendToSource(app, { kind: "chat", spaceId: "personal", title: "项目 A", uri: "lark:oc_a", lines: ["周五交付"] }).id;
  const member = createUser(app, { id: "lin", name: "小林" }).id;
  const headers = { authorization: "Bearer " + createApiToken(app, member) };
  const mine = { task, scope: "mine", add: [{ id: "review", instructions: "项目 A 需要评审吗？" }], reason: "负责评审" };
  const global = { ...mine, scope: "global" };

  it("成员只读自己的生效层，保存、回放和撤回只能指定 mine", async () => {
    for (const payload of [global, { ...global, scope: "chat", chat }]) {
      for (const path of ["", "/replay", "/revert"]) {
        const res = await server.inject({ method: path ? "POST" : "PUT", url: url + path, headers,
          payload: path === "/revert" ? { task, scope: payload.scope, chat, reason: "撤回" } : payload });
        expect(res.statusCode, res.body).toBe(403);
      }
    }
    expect((await server.inject({ url: url + "?task=" + task + "&chat=" + chat, headers })).statusCode).toBe(403);
    const replay = await server.inject({ method: "POST", url: url + "/replay", headers, payload: { ...mine, days: 3 } });
    expect(replay.json()).toEqual({ recomputed: 0, unavailable: 0, more: 0, less: 0, missed: 0, missedGroups: [] });
    expect((await server.inject({ url: url + "?task=" + task, headers })).json().layers).toEqual([]);
    const saved = await server.inject({ method: "PUT", url, headers, payload: mine });
    expect(saved.json()).toMatchObject({ layers: [{ scope: "member", scope_id: member, by: "user" }], replay: replay.json() });
    expect((await server.inject({ url: url + "?task=" + task, headers })).json().plan.questions.at(-1).id).toBe("review");
    expect((await server.inject({ url: url + "?task=" + task })).json().layers).toEqual([]);
    const reverted = await server.inject({ method: "POST", url: url + "/revert", headers, payload: { task, scope: "mine", reason: "撤回" } });
    expect(reverted.json().layers).toEqual([]);
  });

  it("本人可回放、保存和撤回全局与会话方案，成员读到全局的锁题", async () => {
    for (const scope of ["global", "chat"]) {
      const target = { task, scope, chat: scope === "chat" ? chat : undefined, reason: "保留事实题" };
      const payload = { ...target, locked: ["facts"] };
      expect((await server.inject({ method: "POST", url: url + "/replay", payload })).statusCode).toBe(200);
      expect((await server.inject({ method: "PUT", url, payload })).json().layers[0].scope).toBe(scope);
      const plan = await server.inject({ url: url + "?task=" + task + (scope === "chat" ? "&chat=oc_a" : ""),
        headers: scope === "global" ? headers : {} });
      expect(plan.json().locked).toEqual(["facts"]);
      expect((await server.inject({ method: "POST", url: url + "/revert", payload: target })).json().layers).toEqual([]);
    }
    expect((await server.inject({ url: url + "?task=ingest-condition" })).statusCode).toBe(400);
    expect((await server.inject({ method: "POST", url: "/api/proposals",
      payload: { kind: "decision-plan", input: global } })).statusCode).toBe(403);
  });
});
