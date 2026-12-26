import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { ingestPlan } from "../../../../src/context/sources/ingest-plan.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { testApp } from "../../../helpers.ts";

describe("精读判断方案接口", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await server.close();
    app.db.close();
  });
  const task = "ingest-precheck", url = "/api/ai/decision/plans";
  const chat = (await appendToSource(app, { kind: "chat", spaceId: "personal", title: "项目 A", uri: "lark:oc_a", lines: ["周五交付"] })).id;
  const member = (await createUser(app, { id: "lin", name: "小林" })).id;
  const headers = { authorization: "Bearer " + await createApiToken(app, member) };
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

async function planServer() {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  onTestFinished(async () => {
    await server.close();
    app.db.close();
  });
  const url = "/api/ai/decision/plans", task = ingestPlan.task;
  const as = async (id: string, role = "member") => {
    await createUser(app, { id, name: "小林", role });
    return { authorization: "Bearer " + await createApiToken(app, id) };
  };
  type Headers = Awaited<ReturnType<typeof as>>;
  const get = (headers?: Headers, chat?: string) => server.inject({ url, query: { task, ...(chat && { chat }) }, headers });
  const put = (patch: object, headers?: Headers) => server.inject({ method: "PUT", url, headers,
    payload: { task, scope: headers ? "mine" : "global", reason: "调整题目", ...patch } });
  const post = (action: "revert" | "replay", patch: object, headers?: Headers) => server.inject({
    method: "POST", url: url + "/" + action, headers, payload: { task, scope: headers ? "mine" : "global", reason: "核对题目", ...patch },
  });
  return { app, as, get, put, post };
}

it("GET 列出生效、替换和撤回的版本，撤回后再保存沿用恢复的版本，最多 20 条", async () => {
  const { get, put, post } = await planServer();
  const first = (await put({ disable: ["facts"], reason: "先停事实题" })).json().layers[0];
  const off = (await get()).json();
  expect(off.disabled).toEqual([{ id: "facts", instructions: ingestPlan.questions[1].instructions,
    source: "builtin", disabledIn: "global", canEnable: true }]);
  const second = (await put({ enable: ["facts"] })).json().layers[0];
  const third = (await put({ disable: ["alert"] })).json().layers[0];
  expect((await post("revert", {})).json().layers).toEqual([second]);
  const restored = (await get()).json();
  expect(restored.plan).toEqual(ingestPlan);
  expect(restored.disabled).toEqual([]);
  expect(restored.history).toMatchObject([
    { id: third.id, state: "reverted", reverted_at: expect.any(String), reverted_by: "owner" },
    { id: second.id, state: "active" },
    { id: first.id, state: "replaced", replaced_at: second.created_at, scope: "global", scope_id: "",
      patch: { disable: ["facts"] }, by: "user", by_user: "owner", reason: first.reason, created_at: first.created_at },
  ]);
  const latest = (await put({ disable: ["mine"] })).json().layers[0];
  expect(latest.replaces).toBe(second.id);
  expect((await get()).json().history.map((v: { state: string }) => v.state)).toEqual(["active", "reverted", "replaced", "replaced"]);
  const ids = [];
  for (let i = 0; i < 20; i++) ids.unshift((await put({ edit: [{ id: "facts", weight: i }] })).json().layers[0].id);
  expect((await get()).json().history.map((v: { id: string }) => v.id)).toEqual(ids);
});

it("成员能看到会话里哪些题停在哪层，只拿到自己的补丁、修改原因和历史", async () => {
  const { app, as, get, put, post } = await planServer();
  const headers = await as("lin");
  const chat = (await appendToSource(app, { kind: "chat", spaceId: personalSpaceId("lin"), title: "项目 A", uri: "lark:oc_a", lines: ["验收"] })).id;
  const added = { id: "review", instructions: "项目 A 要评审吗？", weight: 2 };
  const global = (await put({ add: [added], disable: ["facts"], reason: "全局修改原因" })).json().layers[0];
  const local = { scope: "chat", chat };
  const layer = (await put({ ...local, disable: ["review"], reason: "会话修改原因" })).json().layers[1];
  const other = await put({ disable: ["profile"], reason: "其他成员修改原因" }, await as("wang"));
  expect(other.statusCode).toBe(200);
  const saved = (await put({ disable: ["mine"], reason: "个人修改原因" }, headers)).json();
  expect(saved.layers).toMatchObject([{ scope: "member", scope_id: "lin" }]);
  const mine = (await get(headers, chat)).json();
  expect(mine.plan.questions).toEqual(ingestPlan.questions.slice(2));
  expect(mine.layers).toEqual(saved.layers);
  expect(mine.history).toMatchObject([{ id: saved.layers[0].id, scope: "member", state: "active", reason: "个人修改原因" }]);
  expect(mine.disabled).toEqual([
    { id: "mine", instructions: ingestPlan.questions[0].instructions, source: "builtin", disabledIn: "member", canEnable: true },
    { id: "facts", instructions: ingestPlan.questions[1].instructions, source: "builtin", disabledIn: "global", canEnable: false },
    { ...added, source: "global", disabledIn: "chat", canEnable: false },
  ]);
  for (const id of ["facts", "review"]) expect((await put({ enable: [id], chat }, headers)).statusCode).toBe(403);
  expect((await post("revert", {}, headers)).json().layers).toEqual([]);
  expect((await get(headers)).json().history).toMatchObject([{ scope_id: "lin", state: "reverted", reverted_by: "lin" }]);
  expect((await get()).json().history).toMatchObject([{ id: global.id }]);
  await post("revert", local);
  expect((await get(undefined, chat)).json().history).toMatchObject([{ id: layer.id, state: "reverted" }, { id: global.id }]);
});

it("访客和只读观察者都不能用四个接口，持有设置权限的非本人也只能改自己的方案", async () => {
  const { app, as, get, put, post } = await planServer();
  for (const role of ["viewer", "observer"]) {
    const headers = await as(role, role);
    for (const res of [await get(headers), await put({ disable: ["facts"] }, headers), await post("replay", {}, headers),
      await post("revert", {}, headers)]) expect(res.statusCode, res.body).toBe(403);
  }
  const role = await saveRole(app, { id: "config", scope: "global", name: "设置管理", permissions: ["settings.manage"] });
  const headers = await as("lin", role.id);
  await put({ disable: ["facts"] });
  expect((await get(headers)).json()).toMatchObject({ layers: [], history: [] });
  expect((await put({ scope: "global", enable: ["facts"] }, headers)).statusCode).toBe(403);
  expect((await put({ disable: ["mine"] }, headers)).json().layers).toMatchObject([{ scope: "member", scope_id: "lin" }]);
});
