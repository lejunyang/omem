import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { GLOBAL, placeOf } from "../../../../src/context/search/plan/layers.ts";
import { readSearchPlan } from "../../../../src/context/search/plan/manage.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { decideProposal, listVisibleProposals, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { testApp } from "../../../helpers.ts";

describe("在对话里和网页上改检索方式", () => {
  let app: App, server: Awaited<ReturnType<typeof startServer>>, chatRun: string;
  type Call = [name: string, args: object, userId?: string, rest?: Partial<ToolContext>];
  const raw = (...[name, args, userId = "owner", rest = {}]: Call) =>
    callTool({ app, runId: chatRun, spaceId: "shop", spaces: null, tools: null, actor: "agent", userId, role: "assistant", ...rest }, name, args);
  const call = async (...c: Call) => { const out = await raw(...c); expect(out.isError, out.text).toBe(false); return out.text; };
  const refused = async (...c: Call) => { const out = await raw(...c); expect(out.isError, out.text).toBe(true); return out.text; };
  const patch = async (space?: string) => (await readSearchPlan(app, space ? placeOf(space) : GLOBAL)).patch;

  beforeAll(async () => {
    app = await testApp();
    app.config.embeddings.provider = "none";
    server = await startServer(app, { port: 0, quiet: true });
    await createUser(app, { id: "lin", name: "小林" });
    await createUser(app, { id: "wang", name: "小王" });
    for (const id of ["shop", "pay"]) await createSpace(app, { id, name: `项目 ${id}`, kind: "project" });
    await addMember(app, "shop", "lin", "manager");
    await addMember(app, "shop", "wang", "reader");
    await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "shop.md", title: "退款说明", text: "退款三天到账。" });
    await upsertSource(app, { spaceId: "shop", kind: "chat", uri: "chat:shop", title: "退款群", text: "[10:00] 小周: 退款到账了" });
    chatRun = (await createRun(app, { kind: "ask", spaceId: "shop", title: "对话", userId: "wang" })).id;
  });
  afterAll(async () => { await server.close(); app.db.close(); });
  beforeEach(async () => {
    // 每一版指着它换下的那版，MySQL 逐行核对外键，先解开才删得掉。
    await run(app.db, "update decision_plan_layers set replaces = null");
    for (const table of ["decision_plan_layers", "proposals", "asks"]) await run(app.db, `delete from ${table}`);
  });

  it("主人说一句，试过再存，下一次搜索就照新的来，能退回去", async () => {
    expect(await call("try_search_plan", { kinds: { chat: false } })).toContain("样本不够，看不出好坏。照样可以存。");
    expect(await patch()).toEqual({});
    const saved = await call("save_search_plan", { kinds: { chat: false, definitions: { weight: 2 } }, reason: "查数先看口径" });
    expect(saved).toContain("存好了，全局从下一次搜索起照新的来");
    expect(saved).toContain("- 聊天：没单独说 → 不查");
    expect(await call("search", { query: "退款" })).not.toContain("退款群");
    const read = await call("read_search_plan", {});
    for (const text of ["- 聊天：不查", "- 口径：算 2 份", "为什么：查数先看口径", "sources 材料（其中 ", "cases 排查与回复案例"]) expect(read).toContain(text);
    expect(await call("read_search_plan", { space: "shop" })).toMatch(/这一层写了：\n- 没改过，都照默认\n\n全局写了[^]*- 聊天：不查/);
    expect(await call("save_search_plan", { revert: true, reason: "还是要看聊天" })).toContain("已退回上一版");
    expect(await call("search", { query: "退款" })).toContain("退款群");
    expect(await refused("save_search_plan", { kinds: { 会议: false } })).toContain("meeting 会议与妙记");
  });

  it("空间的管理者改自己的空间直接生效，改不了全局，看不到别的空间", async () => {
    expect(await call("save_search_plan", { space: "shop", kinds: { chat: { days: 30 } } }, "lin")).toContain("存好了，空间 shop");
    expect(await patch("shop")).toEqual({ kinds: { chat: { days: 30 } } });
    expect(await refused("read_search_plan", {}, "lin")).toContain("只有主人");
    expect(await refused("save_search_plan", { revert: true }, "lin")).toContain("只有主人");
    expect(await refused("read_search_plan", { space: "pay" }, "lin")).toContain("没有空间 pay");
    for (const tool of ["try_search_plan", "save_search_plan"]) expect(await refused(tool, { space: "pay", kinds: { chat: false } }, "lin")).toContain("没有空间 pay");
    expect(await refused("read_search_plan", { space: "shop" }, "wang")).toContain("只有空间的管理者");
    expect(await refused("save_search_plan", { space: "shop", kinds: { chat: false } }, "lin", { role: "coder" })).toContain("只有主助手");
  });

  it("没权定的提给能定的人：同意才生效，能撤销；原来写了什么不给提的人看", async () => {
    await call("save_search_plan", { space: "shop", kinds: { code: false } }, "lin");
    await call("try_search_plan", { space: "shop", kinds: { chat: false } }, "wang");
    const said = await call("save_search_plan", { space: "shop", kinds: { chat: false }, reason: "群里太吵" }, "wang");
    expect(said).toContain("已经提给能管这个空间的人");
    expect(await patch("shop")).toEqual({ kinds: { code: false } });
    const mine = (await listVisibleProposals(app, { userId: "wang", runId: null }, { limit: 10 })).entries;
    expect(mine.map(p => [p.ref.kind, p.title, p.state])).toEqual([["search-plan", "改「项目 shop」的检索方式：聊天：不查", "pending"]]);
    const see = async (userId: string) => (await readProposalDetail(app, { userId, runId: null }, mine[0].ref)).diff;
    expect(await see("wang")).toEqual([
      { label: "聊天", before: null, after: "不查" }, { label: "为什么", before: null, after: "群里太吵" },
      { label: "试过的结果", before: null, after: "提的人自己最近能拿来试的问题一个也没有，样本不够，看不出好坏。" },
    ]);
    await call("save_search_plan", { space: "shop", kinds: { chat: { max: 3 } } }, "lin");
    expect((await see("lin"))[0]).toEqual({ label: "聊天", before: "最多 3 条", after: "不查" });
    const decide = async (action: "adopt" | "undo", p: Proposal) => decideProposal(app, { userId: "lin", runId: null }, p.ref, { action, version: p.version });
    const adopted = await decide("adopt", (await readProposalDetail(app, { userId: "lin", runId: null }, mine[0].ref)).proposal);
    expect(await patch("shop")).toEqual({ kinds: { chat: false, code: false } });
    expect((await readSearchPlan(app, placeOf("shop"))).layer).toMatchObject({ by: "proposal", by_user: "lin", reason: "群里太吵" });
    await decide("undo", adopted);
    expect(await patch("shop")).toEqual({ kinds: { chat: { max: 3 }, code: false } });
  });

  it("全局的提给主人；同一处最多等三条", async () => {
    await call("save_search_plan", { rerank: false }, "lin");
    const asks = await all<{ user_id: string }>(app.db, "select user_id from asks where status = 'pending'");
    expect(asks).toEqual([{ user_id: "owner" }]);
    for (const days of [7, 30]) await call("save_search_plan", { kinds: { chat: { days } } }, "wang");
    expect(await refused("save_search_plan", { kinds: { chat: false } }, "wang")).toContain("已经有 3 条");
    expect(await call("save_search_plan", { space: "shop", kinds: { chat: false } }, "wang")).toContain("已经提给");
  });

  it("网页搜索选了空间按那个空间，没选按本人的个人空间", async () => {
    await call("save_search_plan", { space: "shop", kinds: { chat: false } });
    await call("save_search_plan", { space: "personal", kinds: { doc: false } });
    const hits = async (query: string) => ((await server.inject({ url: `/api/search?q=${encodeURIComponent("退款")}${query}` })).json().hits as { uri?: string }[]).map(h => h.uri);
    expect(await hits("&space=shop")).toEqual(["shop.md"]);
    expect(await hits("")).toEqual(["chat:shop"]);
    const { gaps } = (await server.inject({ url: `/api/search?q=${encodeURIComponent("退款")}&space=shop` })).json();
    expect(gaps).toBe("按设好的检索方式，没查聊天");
  });

  it("网页接口：各人只看得到、改得了自己定的那几处", async () => {
    const headers = { authorization: `Bearer ${await createApiToken(app, "lin")}` }, url = "/api/search/plan";
    await run(app.db, "delete from audit_events");
    const got = (await server.inject({ url: `${url}?space=shop`, headers })).json();
    expect(got).toMatchObject({ patch: {}, above: {}, layer: null, history: [], rerank: null });
    expect(got.kinds.map((k: { name: string }) => k.name)).toContain("definitions");
    expect(got.routes.map((r: { usual: number }) => typeof r.usual)).not.toContain("undefined");
    const put = (payload: object, as?: Record<string, string>) => server.inject({ method: "PUT", url, payload, headers: as });
    expect((await put({ space: "shop", kinds: { chat: { days: 30 } }, reason: "只看最近的" }, headers)).json()).toMatchObject({
      patch: { kinds: { chat: { days: 30 } } }, layer: { by: "user", by_user: "lin" }, people: { lin: "小林" },
      history: [{ state: "active", reason: "只看最近的", changes: [{ key: "kinds.chat", label: "聊天", before: null, after: "只要最近 30 天的" }] }],
    });
    expect((await server.inject({ url, headers })).statusCode).toBe(403);
    expect((await put({ kinds: { chat: false } }, headers)).statusCode).toBe(403);
    expect((await server.inject({ url: `${url}?space=pay`, headers })).statusCode).toBe(404);
    expect((await put({ space: "shop", kinds: { chat: { days: 30 } } }, headers)).statusCode).toBe(400);
    const started = await server.inject({ method: "POST", url: `${url}/try`, payload: { space: "shop", kinds: { chat: null } }, headers });
    expect(started.json()).not.toHaveProperty("patch");
    await expect.poll(async () => (await server.inject({ url: `${url}/try/${started.json().id}`, headers })).json().result).toEqual({ questions: 0, enough: false });
    expect((await server.inject({ url: `${url}/try/${started.json().id}` })).statusCode).toBe(404);
    expect((await server.inject({ method: "POST", url: `${url}/revert`, payload: { space: "shop" }, headers })).json().patch).toEqual({});
    expect(await one(app.db, "select count(*) n from audit_events where action in ('search-plan.save','search-plan.revert') and actor = 'lin'")).toEqual({ n: 2 });
  });
});
