import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext, toolSchemas } from "../../../../src/agents/tools.ts";
import { mergeSpace } from "../../../../src/app/space-merge/index.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { applyChange, changed, kindNames, planChange, planDiff, planGaps, planKinds } from "../../../../src/context/search/plan/change.ts";
import { GLOBAL, placeOf, planFor, planForTool, registerSectionPlan } from "../../../../src/context/search/plan/layers.ts";
import { ownPlace, readSearchPlan, revertSearchPlan, writeSearchPlan } from "../../../../src/context/search/plan/manage.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../helpers.ts";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe("检索方式分层", () => {
  let app: App;
  const source = async (kind: string, uri: string, spaceId: string, days = 0) => {
    const s = await upsertSource(app, { spaceId, kind: kind as "doc", uri, title: `退款 ${uri}`, text: `退款要先核对订单，这一份是 ${uri}。` });
    if (days) await run(app.db, "update sources set updated_at = ? where id = ?", ago(days), s.id);
  };
  const found = async (o: Partial<SearchOptions> = {}) =>
    (await search(app, "退款", { userId: "owner", limit: 20, rerank: false, ...o })).map(h => h.type === "chunk" ? h.uri! : h.type);
  const save = (space: string | undefined, change: object, by = "owner") =>
    writeSearchPlan(app, space ? placeOf(space) : GLOBAL, planChange.parse(change), "试试", "user", by);
  const ctx = (spaceId: string, rest: Partial<ToolContext> = {}): ToolContext => ({ app, runId: null, spaceId, spaces: null, tools: null, actor: "agent", userId: "owner", ...rest });
  const ask = async (spaceId: string, args: object = {}, rest: Partial<ToolContext> = {}) => (await callTool(ctx(spaceId, rest), "search", { query: "退款", limit: 20, ...args })).text;

  beforeAll(async () => {
    app = await testApp();
    app.config.embeddings.provider = "none";
    await createUser(app, { id: "lin", name: "小林" });
    for (const id of ["shop", "pay", "old"]) await createSpace(app, { id, name: `项目 ${id}`, kind: "project" });
    await addMember(app, "shop", "lin", "manager");
    await addMember(app, "pay", "lin", "reader");
    await source("doc", "shop.md", "shop");
    await source("chat", "chat:shop", "shop");
    await source("chat", "chat:old", "shop", 60);
    await source("doc", "pay.md", "pay");
    await writePage(app, "shop", "guide/refund", { meta: { title: "退款指南", summary: "退款怎么办。" }, body: "退款先查订单。" }, { commit: false });
    await remember(app, { spaceId: "shop", kind: "fact", subject: "退款", content: "退款当天到账" });
  });
  afterAll(() => app.db.close());
  beforeEach(async () => {
    // 每一版指着它换下的那版，MySQL 逐行核对外键，先解开才删得掉。
    await run(app.db, "update decision_plan_layers set replaces = null");
    await run(app.db, "delete from decision_plan_layers");
    registerSectionPlan(async () => undefined);
  });

  it("都没改过时只多知道一个发起的空间，搜出来的和原来一字不差", async () => {
    expect(await planFor(app, { spaceId: "shop" })).toEqual({ home: "shop" });
    expect(await planFor(app, {})).toEqual({});
    const plain = await search(app, "退款", { userId: "owner", limit: 20 });
    expect(plain.length).toBeGreaterThan(5);
    expect(await search(app, "退款", { userId: "owner", limit: 20, ...await planFor(app, { spaceId: "shop" }) })).toEqual(plain);
    const before = await ask("shop");
    await save("shop", { kinds: { memory: { weight: 0.1 } } });
    expect(await ask("shop")).not.toBe(before);
    await revertSearchPlan(app, placeOf("shop"), "不要了", "owner");
    expect(await ask("shop")).toBe(before);
  });

  it("全局、空间、栏目、这一次，后面的盖前面的，只认发起的那个空间", async () => {
    await save(undefined, { kinds: { chat: { max: 3, days: 30 }, code: false }, rerank: 40 });
    await save("shop", { kinds: { chat: { days: 7 } }, here: 1.3 });
    await save("pay", { kinds: { chat: false } });
    registerSectionPlan(async (_app, spaceId, section) => spaceId === "shop" && section === "metrics" ? { kinds: { pages: { weight: 2 } } } : undefined);
    expect(await planFor(app, { spaceId: "old" })).toEqual({ kinds: { chat: { max: 3, days: 30 }, code: false }, rerank: 40, home: "old" });
    expect(await planFor(app, { spaceId: "shop", section: "metrics", call: { rerank: false } }))
      .toEqual({ kinds: { chat: { max: 3, days: 7 }, code: false, pages: { weight: 2 } }, rerank: false, here: 1.3, home: "shop" });
    expect(await planFor(app, { spaceId: "shop", section: "别的" })).not.toHaveProperty("kinds.pages");
    expect(await planFor(app, { spaceId: "shop", trying: { ...placeOf("shop"), patch: { here: 2 } } })).toMatchObject({ here: 2, kinds: { chat: { days: 30 } } });
  });

  it("这一次点名的种类照样查，给了起始时间就不看存着的天数", async () => {
    await save("shop", { kinds: { chat: false, sources: { days: 30 }, memory: { weight: 2 } } });
    expect((await planFor(app, { spaceId: "shop", asked: ["chat", "memory"] })).kinds).toEqual({ chat: { weight: 1 }, sources: { days: 30 }, memory: { weight: 2 } });
    expect((await planFor(app, { spaceId: "shop", since: ago(90) })).kinds).toEqual({ chat: false, sources: {}, memory: { weight: 2 } });
    await save("shop", { kinds: { chat: null, sources: false } });
    expect((await planFor(app, { spaceId: "shop", asked: ["chat"] })).kinds).toMatchObject({ sources: false, chat: { weight: 1 } });
    // 隔着一层也算：口径是工作文件，工作文件是材料。人物在知识页里的那些也打开。
    expect((await planFor(app, { spaceId: "shop", asked: ["definitions"] })).kinds).toMatchObject({ sources: false, definitions: { weight: 1 } });
    await save("shop", { kinds: { sources: null, pages: false } });
    expect((await planFor(app, { spaceId: "shop", asked: ["people"] })).kinds).toMatchObject({ pages: false, people: { weight: 1 } });
    await save("shop", { kinds: { sources: false, pages: null } });
    expect(await found({ ...await planFor(app, { spaceId: "shop", asked: ["chat"] }), only: ["chat"], spaces: ["shop"] })).toEqual(["chat:shop", "chat:old"]);
  });

  it("搜索工具按对话所在的空间，点名一个空间就按那个空间的，并说明哪些没查", async () => {
    await save("shop", { kinds: { chat: { days: 30 }, memory: false } });
    const inShop = await ask("shop");
    expect(inShop).toContain("（按设好的检索方式，没查记忆，聊天只查了最近 30 天的。不等于没有：要用就点名种类、给起始日期再查。）");
    expect(inShop).toContain("chat:shop");
    expect(inShop).not.toContain("chat:old");
    expect(inShop).not.toContain("退款当天到账");
    expect(await ask("shop", { kinds: ["memory"] })).toContain("退款当天到账");
    expect(await ask("pay", { space: "shop" })).not.toContain("chat:old");
    for (const text of [await ask("pay", { space: "*" }), await ask("shop", { space: "pay" })]) expect(text).not.toContain("检索方式");
    expect(await ask("pay", { space: "*" })).toContain("chat:old");
  });

  it("整理知识的角色和回放不看这些设置", async () => {
    await save("shop", { kinds: { chat: false } });
    expect(await planForTool(ctx("shop", { role: "wiki-checker" }))).toEqual({});
    expect(await planForTool(ctx("shop", { role: "distiller" }))).toEqual({});
    expect(await planForTool(ctx("shop", { view: {} }))).toEqual({});
    expect(await planForTool(ctx("shop", { role: "assistant" }))).toEqual({ kinds: { chat: false }, home: "shop" });
    expect(await ask("shop", {}, { role: "wiki-checker" })).toContain("chat:shop");
  });

  it("存、退回、再退回，每次都留审计；不同的空间各管各的", async () => {
    await save("shop", { kinds: { chat: { days: 30 } } });
    await save("shop", { kinds: { memory: { weight: 2 } } }, "lin");
    await save("pay", { rerank: false });
    expect((await readSearchPlan(app, placeOf("shop"))).patch).toEqual({ kinds: { chat: { days: 30 }, memory: { weight: 2 } } });
    await revertSearchPlan(app, placeOf("shop"), "不对", "lin");
    const back = await readSearchPlan(app, placeOf("shop"));
    expect(back.patch).toEqual({ kinds: { chat: { days: 30 } } });
    expect(back.history.map(h => h.state)).toEqual(["reverted", "active"]);
    expect(back.history[0]).toMatchObject({ by_user: "lin", reverted_by: "lin" });
    // 不限几天内：三个月后发现不好也退得回去。
    await run(app.db, "update decision_plan_layers set created_at = ? where scope_id = 'shop'", ago(90));
    await revertSearchPlan(app, placeOf("shop"), "不对", "owner");
    expect((await readSearchPlan(app, placeOf("shop"))).patch).toEqual({});
    await expect(revertSearchPlan(app, placeOf("shop"), "没了", "owner")).rejects.toThrow("已经被替换或撤回");
    expect((await readSearchPlan(app, placeOf("pay"))).patch).toEqual({ rerank: false });
    const audits = await all<{ action: string; actor: string }>(app.db, "select action, actor from audit_events where action like 'search-plan.%' order by id");
    expect(audits.slice(-5).map(a => `${a.action} ${a.actor}`)).toEqual(["search-plan.save owner", "search-plan.save lin", "search-plan.save owner", "search-plan.revert lin", "search-plan.revert owner"]);
  });

  it("全局只有主人定，空间只有能管它的人定，看不到的空间和没有一样", async () => {
    const lin = { app, userId: "lin", spaces: null };
    await expect(ownPlace(lin)).rejects.toThrow("只有主人");
    expect(await ownPlace(lin, "shop")).toEqual(placeOf("shop"));
    await expect(ownPlace(lin, "pay")).rejects.toThrow("只有空间的管理者");
    await expect(ownPlace(lin, "old")).rejects.toThrow("没有空间 old");
    await expect(ownPlace({ ...lin, spaces: ["pay"] }, "shop")).rejects.toThrow("没有空间 shop");
    expect(await ownPlace({ app, userId: "owner", spaces: null })).toEqual(GLOBAL);
    await createUser(app, { id: "visitor", name: "小周", role: "viewer" });
    await addMember(app, "shop", "visitor", "manager");
    await expect(ownPlace({ app, userId: "visitor", spaces: null }, "shop")).rejects.toThrow("访客");
  });

  it("空间合并后检索方式跟着走，两边都改过时留目标空间的", async () => {
    for (const [id, here] of [["from", 2], ["later", 3]] as const) {
      await createSpace(app, { id, name: `项目 ${id}`, kind: "project" });
      await save(id, { here });
      await mergeSpace(app, id, { into: "old", dryRun: false }, "owner", false);
      expect(await planFor(app, { spaceId: "old" })).toEqual({ here: 2, home: "old" });
    }
  });

  it("改动并进原来那份，null 去掉，说重新查就盖过大类的不查", () => {
    const old = { kinds: { chat: { max: 3, days: 30 }, code: false as const }, routes: { uses: false }, rerank: 40 };
    const change = (c: object) => applyChange(old, planChange.parse(c));
    expect(change({ kinds: { chat: { days: null, weight: 2 } } }).kinds).toEqual({ chat: { max: 3, weight: 2 }, code: false });
    expect(change({ kinds: { chat: { days: null, max: null }, code: null }, routes: { uses: null }, rerank: null })).toEqual({});
    expect(change({ kinds: { chat: { weight: 0 }, code: true } }).kinds).toEqual({ chat: false, code: { weight: 1 } });
    expect(change({ kinds: { chat: true } }).kinds).toMatchObject({ chat: { max: 3, days: 30, weight: 1 } });
    expect(() => changed(old, { kinds: { code: false } })).toThrow("和现在一样");
    expect(() => changed(old, { kinds: { 会议: { max: 1 } } })).toThrow("meeting 会议与妙记");
    for (const wrong of [{ kinds: { chat: { max: 0 } } }, { kinds: { chat: { 天数: 3 } } }, { routes: { bm25: 1 } }, { rerank: 1000 }, { here: -1 }]) expect(planChange.safeParse(wrong).success).toBe(false);
  });

  it("种类有名有姓，改了什么说得出来", () => {
    const kinds = planKinds();
    expect(kinds.find(k => k.name === "chat")).toMatchObject({ label: "聊天", in: ["sources"] });
    expect(kinds.find(k => k.name === "cases")).toMatchObject({ in: ["work", "pages"] });
    expect(kinds.find(k => k.name === "definitions")).toMatchObject({ label: "口径", in: ["work"] });
    expect(kinds.map(k => k.name)).not.toContain("chats");
    // 人物在知识页里有，画像里也有，不跟着哪一边，单独列。画像自己的名字不给人看，也写不进来。
    expect(kinds.find(k => k.name === "people")).toMatchObject({ label: "人物与群画像", in: ["pages", "profiles"] });
    expect(kinds.map(k => k.name)).not.toContain("profiles");
    expect(() => changed({}, { kinds: { profiles: false } })).toThrow("没有「profiles」这一类，可以写的有：");
    expect(kinds.findIndex(k => k.name === "lines")).toBe(kinds.findIndex(k => k.name === "items") + 1);
    expect(kindNames()).toMatch(/^sources 材料（其中 doc 文档、[^）]*、work 工作文件（其中 definitions 口径））、/);
    for (const text of ["、pages 知识页、", "、items 事项（其中 lines 工作线）", "、people 人物与群画像"]) expect(kindNames()).toContain(text);
    expect(planDiff({ kinds: { chat: { days: 30 } } }, { kinds: { chat: { days: 7, max: 3 }, code: false }, routes: { uses: false }, rerank: false })).toEqual([
      { key: "kinds.chat", label: "聊天", before: "只要最近 30 天的", after: "最多 3 条，只要最近 7 天的" },
      { key: "kinds.code", label: "代码", before: null, after: "不查" },
      { key: "routes.uses", label: "找法：以往用过", before: null, after: "不用" },
      { key: "rerank", label: "重排", before: null, after: "不重排" },
    ]);
    expect(planGaps({ kinds: { chat: { weight: 2 } } })).toBe("");
    // 只问某几类时，只说和它们有关的：大类说的也算，别的种类不提。
    const set = { memory: false, sources: { days: 90 }, code: false } as const;
    expect(planGaps({ kinds: set }, ["pages"])).toBe("");
    expect(planGaps({ kinds: set }, ["chat"])).toBe("按设好的检索方式，材料只查了最近 90 天的");
    expect(planGaps({ kinds: set }, ["sources"])).toBe("按设好的检索方式，没查代码，材料只查了最近 90 天的");
    // 大类不查、里面有一类照查的，不能说成都没查；只问那一类时它查全了，没什么要说。
    const chatOnly = { sources: false, chat: { weight: 1 }, doc: { days: 30 } } as const;
    expect(planGaps({ kinds: chatOnly })).toBe("按设好的检索方式，没查材料（聊天除外）");
    expect(planGaps({ kinds: chatOnly }, ["chat"])).toBe("");
    expect(planGaps({ kinds: { work: { days: 7 } } }, ["definitions"])).toBe("按设好的检索方式，工作文件只查了最近 7 天的");
  });

  it("工具说明里的种类是现列的，关掉的不列", () => {
    const said = () => toolSchemas(new Set(["search", "try_search_plan", "save_search_plan"])).map(t => (t.inputSchema.properties as Record<string, { description: string }>).kinds.description);
    expect(said()).toHaveLength(3);
    for (const text of said()) expect(text).toContain(`：${kindNames()}。`);
    syncModules({ context: { disabled: ["definitions"] } });
    try {
      expect(planKinds().map(k => k.name)).not.toContain("definitions");
      for (const text of said()) expect(text).toContain("work 工作文件）");
    } finally { syncModules({}); }
    for (const text of said()) expect(text).toContain("definitions 口径");
  });
});
