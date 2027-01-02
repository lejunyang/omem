import { afterEach, describe, expect, it } from "vitest";
import "../../../../src/main.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { addItemEvent, type ItemInput, upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { reconcileRows } from "../../../../src/context/search/rows/store.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { setRange } from "../../../../src/context/shared/range.ts";
import { visibleHits } from "../../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { syncModules({}); resetEmbedder(); for (const app of apps.splice(0)) app.db.close(); });
/** 只读成员默认看不到别人的事项，另外给这一项。 */
const seeOthers = (app: App) => run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('lin','items.view','space','team','allow',?,'owner')", new Date().toISOString());
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.rerank.enabled = false;
  await createSpace(app, { id: "team", name: "项目甲", kind: "project" });
  await createUser(app, { id: "lin", name: "小林" });
  await createUser(app, { id: "wang", name: "小王" });
  await addMember(app, "team", "lin", "reader");
  await seeOthers(app);
  const add = (title: string, more: ItemInput = {}) => upsertItem(app, undefined, { kind: "todo", title, detail: "", spaceId: "team", userId: "owner", ...more }, "user");
  const found = async (q: string, more: Partial<SearchOptions> = {}) => (await search(app, q, { userId: "owner", ...more })).filter(h => h.type === "item").map(h => h.id);
  return { app, add, found };
}

describe("事项和工作线进同一次搜索", () => {
  it("普通搜索里各最多一条，写明是哪一类；点名要查的不限", async () => {
    const { app, add, found } = await setup();
    const todo = await add("核对退款金额", { detail: "先看上周的差额", waitingOn: "财务" });
    const linked = await add("补退款对账的用例", { detail: "[用例表](src:abc#L2)" });
    const line = await add("退款流程改造", { kind: "line", detail: "三期：先改审批 [隐去](src:abc#L1)" });
    await add("退款报表", { kind: "line" });
    const hits = (await search(app, "退款", { userId: "owner" })).filter(h => h.type === "item");
    expect(hits.map(h => h.kind).sort()).toEqual(["items", "lines"]);
    expect(await found("退款", { only: ["items"] })).toHaveLength(4);
    expect(await found("退款", { only: ["lines"] })).toHaveLength(2);
    expect(await found("上周的差额")).toEqual([todo.id]);
    const [shown] = await search(app, "先改审批", { userId: "owner", only: ["lines"] });
    expect(shown).toMatchObject({ id: line.id, title: "退款流程改造", status: "open", spaceId: "team", uri: expect.stringMatching(/^omem:\/\/spaces\/team\/lines\//) });
    expect(shown.snippet).not.toMatch(/隐去|src:/);
    expect((await search(app, "对账的用例", { userId: "owner" })).find(h => h.id === linked.id)?.snippet).toBe("");
  });

  it("改名、收尾、换空间、设成仅私下以后搜不到旧的", async () => {
    const { app, add, found } = await setup();
    const item = await add("核对退款金额");
    await upsertItem(app, item.id, { title: "核对发货数量" }, "user");
    expect(await found("退款")).toEqual([]);
    expect(await found("发货")).toEqual([item.id]);
    await upsertItem(app, item.id, { status: "done" }, "user");
    expect(await found("发货")).toEqual([]);
    expect(await found("发货", { includeHistory: true })).toEqual([item.id]);
    await upsertItem(app, item.id, { status: "open" }, "user");
    await run(app.db, "update items set space_id = 'personal' where id = ?", item.id);
    // 行还没跟上时也按事项现在在哪算。
    expect(await found("发货", { spaces: ["team"] })).toEqual([]);
    expect(await reconcileRows(app)).toBe(1);
    expect(await found("发货", { spaces: ["personal"] })).toEqual([item.id]);
    await setRange(app, "owner", "item", item.id, "private");
    expect(await all(app.db, "select id from search_rows where item = ?", item.id)).toEqual([]);
    expect(await found("发货", { only: ["items"] })).toEqual([]);
    await setRange(app, "owner", "item", item.id, "mine");
    expect(await found("发货")).toEqual([item.id]);
    expect(await reconcileRows(app)).toBe(0);
  });

  it("别人的候选、读不到的空间里的搜不到；几个人一起看时要每个人都看得到", async () => {
    const { app, add, found } = await setup();
    const shared = await add("核对退款金额"), mine = await add("退款的私事", { spaceId: "personal" });
    await add("也许要核对退款", { status: "candidate" });
    expect((await found("退款", { only: ["items"] })).sort()).toEqual([shared.id, mine.id].sort());
    expect(await found("退款", { only: ["items"], userId: "lin" })).toEqual([shared.id]);
    expect(await found("退款", { only: ["items"], userId: "wang" })).toEqual([]);
    expect(await found("退款", { only: ["items"], readers: ["owner", "lin"] })).toEqual([shared.id]);
    // 看得到的不会被排在它前面、这个人看不到的那条挤掉。
    expect(await found("退款", { userId: "lin" })).toEqual([shared.id]);
    // 没有“看别人的事项”这一项权限时，能读空间也只看得到自己的。
    const own = await add("退款的跟进", { userId: "lin" });
    await run(app.db, "delete from member_capability_overrides where user_id = 'lin'");
    expect(await found("退款", { only: ["items"], userId: "lin" })).toEqual([own.id]);
    await seeOthers(app);
    // 读出来以后再核对一遍，认不得的类型谁也不给。
    const hits = [shared, mine].map(i => ({ type: "item", id: i.id, spaceId: i.spaceId, snippet: "" }));
    expect((await visibleHits(app, "lin", hits)).map(h => h.id)).toEqual([shared.id]);
    expect(await visibleHits(app, "wang", hits)).toEqual([]);
    expect(await visibleHits(app, "owner", [{ type: "没见过的", id: "x", spaceId: "team", snippet: "" }])).toEqual([]);
  });

  it("关掉工作线只少工作线，关掉事项两样都没有", async () => {
    const { add, found } = await setup();
    const todo = await add("核对退款金额"), line = await add("退款流程改造", { kind: "line" });
    syncModules({ modules: { disabled: ["lines"] } });
    expect(await found("退款", { only: ["items"] })).toEqual([todo.id]);
    syncModules({ modules: { disabled: ["items"] } });
    expect(await found("退款", { only: ["items"] })).toEqual([]);
    syncModules({});
    expect((await found("退款", { only: ["items"] })).sort()).toEqual([todo.id, line.id].sort());
  });

  it("引用了仅私下的内容，事项随之私下，行也跟着撤掉", async () => {
    const { app, add, found } = await setup();
    const item = await add("核对退款金额", { spaceId: "personal" });
    const memory = await remember(app, { spaceId: "personal", kind: "fact", content: "只有自己知道的一句" });
    await setRange(app, "owner", "memory", memory.id, "private");
    await addItemEvent(app, item.id, "progress", "照着那句话做", "agent", [`mem:${memory.id}`]);
    expect(await found("退款", { only: ["items"] })).toEqual([]);
  });

  it("记忆更贴时，事项排在它后面，也不改记忆的名次", async () => {
    const { app, add } = await setup();
    app.config.embeddings.provider = "local";
    const meaning = (t: string) => new Float32Array(/退款/.test(t) ? [1, 0] : /赔付/.test(t) ? [0.8, 0.6] : [0, 1]);
    setEmbedderForTests({ id: "test:items", embed: async (texts: string[]) => texts.map(meaning) });
    const near = await remember(app, { spaceId: "personal", kind: "fact", content: "退款三天内到账，周末顺延" });
    const item = await add("赔付申请的审批");
    while (await embedPendingRows(app)) { /* 一批一批 */ }
    const hits = await search(app, "退款多久到账", { userId: "owner" });
    expect(hits.map(h => h.id)).toEqual([near.id, item.id]);
    const without = await search(app, "退款多久到账", { userId: "owner", kinds: { items: false } });
    expect(without.map(h => [h.id, h.score])).toEqual([[near.id, hits[0].score]]);
  });
});
