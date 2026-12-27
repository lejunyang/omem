import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { itemMaterials } from "../../../../src/context/items/work/materials.ts";
import { addPerson, setSteward, sharedLine } from "../../../../src/context/items/members/people.ts";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { getItem, itemEvents, upsertItem, type Item } from "../../../../src/context/items/store.ts";
import { startBreakdown } from "../../../../src/context/items/tracking/breakdown/start.ts";
import type { BreakdownChange, Row, Table } from "../../../../src/context/items/tracking/breakdown/schema.ts";
import { tierIdOf } from "../../../../src/context/items/tracking/classify.ts";
import { addLink } from "../../../../src/context/items/tracking/plan/links.ts";
import { fold, foldedFrom, unfold, upgrade } from "../../../../src/context/items/tracking/plan/upgrade.ts";
import { milestonesOf, waitsOf } from "../../../../src/context/items/tracking/plan/store.ts";
import { linePlan } from "../../../../src/context/items/tracking/plan/view.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { BUILTIN_TIERS } from "../../../../src/context/items/tracking/tiers.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../../src/kernel/asks/ask-expiry.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { decideProposal, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import { itemContext } from "../../../../src/loops/intake/listen.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { failWrites, dropFailure } from "../../../db-backends.ts";
import { testApp } from "../../../helpers.ts";
import { yaml } from "../../../loops/flows/team/team-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** 拆大需求、升级和并回（docs/v2/loops/team-tracking.md 4.1、4.2）。 */
let app: App, line: Item, doc: string;
beforeEach(async () => {
  app = await testApp(); app.config.timezone = "Asia/Shanghai";
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: ["space.read", "source.write", "memory.write", "items.view", "work.view", "sources.view", "items.edit"] });
  for (const [id, name] of [["lead", "小周"], ["lin", "小林"], ["wang", "小王"]]) { await createUser(app, { id, name, email: `${id}@example.com` }); await addMember(app, "team", id, "teammate"); }
  line = await upsertItem(app, undefined, { kind: "line", spaceId: "team", userId: "lead", title: "退款改造" }, "user");
  await addPerson(app, line.id, "lin", {}, "lead");
  doc = (await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc/refund", title: "《退款改造需求》", text: "接口由小林做\n前端由小王做\n提测前两件都要好" })).id;
});
afterEach(async () => {
  removeDemo(); vi.useRealTimers();
  await new Promise<void>(r => setImmediate(r));
  app.db.close(); closeVault(app.home);
});

const rows = (): Record<string, unknown>[] => [
  { key: "api", title: "退款接口", detail: "支持部分退款", owner: "小林", tier: "normal", due: "2026-12-25", milestone: "ready", basis: [`src:${doc}#L1`] },
  { key: "web", title: "退款页面", owner: "小王", tier: "tweak", waits: ["api"], milestone: "ready", basis: [`src:${doc}#L2`] },
];
const stones = [{ key: "ready", name: "提测", due: "2026-12-30" }];
/** 助手在为这条线做的那次运行里交一张表。 */
async function propose(input: Record<string, unknown> = {}, user = "lead", runId?: string) {
  const r = runId ? { id: runId } : await createRun(app, { kind: "agent", spaceId: "team", title: "拆", userId: user, input: { spec: "assistant" } });
  const said = await callTool({ app, runId: r.id, spaceId: "team", spaces: ["team"], writable: ["team"], tools: null, actor: "agent", role: "assistant", userId: user }, "propose_breakdown", { line: line.id, rows: rows(), milestones: stones, ...input });
  if (said.isError) throw new Error(said.text);
  return said.text;
}
const pending = async () => (await one<{ id: string; version: string; change: string }>(app.db, "select id,version,change from proposals where kind='line-breakdown' and state='pending'"))!;
const table = async (): Promise<Table> => { const { lineId: _, spaceId: __, ...t } = JSON.parse((await pending()).change) as BreakdownChange; return t; };
const adopt = async (change?: Table, by = "lead") => { const p = await pending(); return decideProposal(app, { userId: by, runId: null }, { kind: "line-breakdown", id: p.id }, { action: "adopt", version: p.version, ...(change ? { change } : {}) }); };
const under = () => all<{ id: string; title: string; user_id: string; tier: string | null; due_at: string | null; source_refs: string }>(app.db, "select * from items where parent_id=? order by created_at,rowid", line.id);
const count = async () => (await one<{ n: number }>(app.db, "select count(*) n from items"))!.n;
const row = (t: Table, title: string) => t.rows.find(r => r.title === title)!;

describe("交一张拆分表", () => {
  it("只存成提议，什么都不建；线的主人和代理负责人来定", async () => {
    await setSteward(app, line.id, "lin", true, "lead");
    const before = await count();
    expect(await propose()).toContain("拆分表交上去了（拆「退款改造」：新建 2 件），在等小周或者代理负责人");
    expect(await count()).toBe(before);
    expect(await table()).toEqual({
      rows: [{ key: "api", item: null, title: "退款接口", detail: "支持部分退款", owner: "lin", tier: "normal", due: "2026-12-25", waits: [], milestone: "ready", basis: [`src:${doc}#L1`] },
        { key: "web", item: null, title: "退款页面", detail: "", owner: "wang", tier: "tweak", due: null, waits: ["api"], milestone: "ready", basis: [`src:${doc}#L2`] }],
      milestones: [{ key: "ready", id: null, name: "提测", due: "2026-12-30", columns: [] }],
    });
    for (const [who, can] of [["lead", true], ["lin", true]] as const) expect((await readProposalDetail(app, { userId: who, runId: null }, { kind: "line-breakdown", id: (await pending()).id })).actions.includes("adopt")).toBe(can);
    await expect(readProposalDetail(app, { userId: "wang", runId: null }, { kind: "line-breakdown", id: (await pending()).id })).rejects.toThrow("提议不存在");
    // 再交一次换掉自己上次那张。
    await propose({ rows: rows().slice(0, 1) });
    expect((await table()).rows.map(r => r.key)).toEqual(["api"]);
    expect((await linePlan(app, line, "lead")).breakdown).toMatchObject({ proposal: { rows: 1 } });
  });

  it("没有依据、依据读不到、负责人和级别不认识、先后绕圈的，一次说全，不收", async () => {
    const secret = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "note/x", title: "私事", text: "一行" })).id;
    const wrong = await propose({ rows: [{ key: "a", title: "没写依据" }, { key: "b", title: "不认识的人", owner: "小赵", basis: [`src:${doc}#L1`] }] }).catch((e: Error) => e.message);
    expect(wrong).toContain("「没写依据」没有依据"); expect(wrong).toContain("「不认识的人」的负责人“小赵”不在能分给的人里");
    const more = await propose({ milestones: [], rows: [{ key: "a", title: "方案甲", tier: "huge", waits: ["b", "z"], basis: [`src:${secret}#L1`] }, { key: "b", title: "方案乙", basis: [`src:${doc}#L1`] }] }).catch((e: Error) => e.message);
    for (const s of ["级别 huge 不在清单里", "要等的 z 不在表里", "「方案甲」的依据里有找不到、读不到，或者不在这个空间里的材料"]) expect(more).toContain(s);
    const loop = await propose({ milestones: [], rows: [{ key: "a", title: "方案甲", waits: ["b"], basis: [`src:${doc}#L1`] }, { key: "b", title: "方案乙", waits: ["a"], basis: [`src:${doc}#L1`] }] }).catch((e: Error) => e.message);
    expect(loop).toContain("先后绕成了一圈：「方案甲」 → 「方案乙」 → 「方案甲」");
    expect(await pending()).toBeUndefined();
  });

  it("设成“仅私下”的材料不能当依据", async () => {
    await run(app.db, "update sources set visibility='private' where id=?", doc);
    await expect(propose()).rejects.toThrow("依据里有找不到、读不到");
  });

  it("外部系统里已有的子单自己列上，不重复拆；确认以后挂到线下，不另建", async () => {
    await signIn(app, "owner");
    setStory(app, "S-1", { title: "退款改造的需求单", assignee: { id: "lead", email: "lead@example.com" } }); setStory(app, "S-2", { title: "退款接口", assignee: { id: "lin", email: "lin@example.com" }, parent: "S-1" });
    await syncTeamTarget(app, (await saveSource(app, "team", "owner", { provider: STORIES, target: "shop", readBy: "owner", enabled: true })).id);
    const itemOf = async (key: string) => (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=?", key))!.id, { setParent } = await import("../../../../src/context/items/parent.ts");
    await setParent(app, await itemOf("S-1"), line.id);
    expect((await getItem(app, await itemOf("S-2"))).parentId).toBeNull();
    await expect(propose()).rejects.toThrow(`「退款接口」已经有了，用那一件（item 写 ${await itemOf("S-2")}），不要再拆一件`);
    await propose({ rows: [{ key: "api", item: await itemOf("S-2"), milestone: "ready" }, { ...rows()[1] }] });
    expect((await table()).rows.map(r => [r.title, r.item])).toEqual([["退款接口", await itemOf("S-2")], ["退款页面", null], ["退款改造的需求单", await itemOf("S-1")]]);
    expect(row(await table(), "退款页面").waits).toEqual([await itemOf("S-2")]);
    const before = await count();
    await adopt();
    expect(await count()).toBe(before + 1);
    expect((await getItem(app, await itemOf("S-2"))).parentId).toBe(line.id);
    expect(await seqMap(await waitsOf(app, (await under()).map(i => i.id)), async l => [(await getItem(app, l.itemId)).title, l.waitsFor])).toEqual([["退款页面", await itemOf("S-2")]]);
  });
});

describe("改完再确认", () => {
  it("改过的表一次建好：事项、归谁、挂到线下、先后、级别、里程碑；重复确认不重复建", async () => {
    app.config.timezone = "America/New_York";
    await propose();
    const t = await table(), test: Row = { key: "n1", item: null, title: "回归测试", detail: "", owner: "lead", tier: null, due: "2026-11-01", waits: ["web"], milestone: "ready", basis: [] };
    row(t, "退款接口").due = "2026-03-08";
    row(t, "退款页面").owner = "lin"; row(t, "退款页面").tier = "normal"; t.milestones[0].name = "可以提测";
    const p = await pending();
    await adopt({ ...t, rows: [...t.rows, test] });
    const items = await under();
    // 切换夏令时的两天都在当地 23:59 截止。
    expect(items.map(i => [i.title, i.user_id, i.tier, i.due_at])).toEqual([
      ["退款接口", "lin", "normal", "2026-03-09T03:59:00.000Z"], ["退款页面", "lin", "normal", null], ["回归测试", "lead", null, "2026-11-02T04:59:00.000Z"],
    ]);
    expect(JSON.parse(items[0].source_refs)).toEqual([`src:${doc}#L1`]);
    const id = (title: string) => items.find(i => i.title === title)!.id;
    expect((await waitsOf(app, items.map(i => i.id))).map(l => [l.itemId, l.waitsFor, l.origin, l.addedBy])).toEqual([[id("退款页面"), id("退款接口"), "breakdown", "lead"], [id("回归测试"), id("退款页面"), "breakdown", "lead"]].sort((a, b) => a[0]!.localeCompare(b[0]!)));
    expect(await milestonesOf(app, line.id)).toMatchObject([{ name: "可以提测", due: "2026-12-30", needs: [{ who: { items: items.map(i => i.id) }, when: null }] }]);
    const n = await count();
    await expect(decideProposal(app, { userId: "lead", runId: null }, { kind: "line-breakdown", id: p.id }, { action: "adopt", version: p.version })).rejects.toThrow();
    expect(await count()).toBe(n);
  });

  it("中间一件失败就全都不建，表还在等确认", async () => {
    await propose();
    // 建到最后告诉人的时候出错：前面建好的都不算。
    const people = await import("../../../../src/kernel/asks/asks.ts"), real = app.db;
    const failure = await failWrites(app.db, "item_links", "insert", "写不进去");
    const before = await count();
    await expect(adopt()).rejects.toThrow(failure.error);
    expect(await count()).toBe(before); expect(await under()).toEqual([]);
    expect((await people.listAsks(app, { status: "pending" })).filter(a => a.handler === "breakdown-assign")).toEqual([]);
    await dropFailure(real, "item_links", failure);
    await adopt();
    expect(await under()).toHaveLength(2);
  });

  it("还没选负责人的不能确认，说清是哪一件；别人不能替线的主人定", async () => {
    await propose({ rows: [{ key: "api", title: "退款接口", basis: [`src:${doc}#L1`] }], milestones: [] });
    await expect(adopt()).rejects.toThrow("「退款接口」还没选负责人");
    await expect(adopt(undefined, "wang")).rejects.toThrow("提议不存在");
    const t = await table(); t.rows[0].owner = "wang"; t.rows[0].basis = [`src:${doc}#L3`];
    await expect(adopt(t)).rejects.toThrow("依据");
    expect(await under()).toEqual([]);
  });
});

describe("这几件分给你", () => {
  const cards = async (who: string) => (await listAsks(app, { status: "pending", userId: who })).filter(a => a.handler === "breakdown-assign");
  it("一个人的几件合成一张；勾了“不是我的”的回到线的主人，其余照归他", async () => {
    await propose({ rows: [...rows(), { key: "log", title: "退款日志", owner: "小林", basis: [`src:${doc}#L1`] }, { key: "own", title: "写方案", owner: "小周", basis: [`src:${doc}#L1`] }] });
    await adopt();
    expect(await cards("lead")).toEqual([]);
    const [card] = await cards("lin");
    expect(await cards("lin")).toHaveLength(1);
    expect(card.question).toContain("小周把「退款改造」拆开了，这 2 件分给你：\n\n- **退款接口**，常规需求，计划 12/25 做完，里程碑「提测」\n- **退款日志**");
    expect((await cards("wang"))[0].question).toContain("- **退款页面**，小改动，先等「退款接口」，里程碑「提测」");
    await answerAsk(app, card.id, { by: "lin", value: { r0: false, r1: true } });
    const owner = async (title: string) => (await under()).find(i => i.title === title)!.user_id;
    expect([await owner("退款接口"), await owner("退款日志")]).toEqual(["lin", "lead"]);
    expect((await itemEvents(app, (await under()).find(i => i.title === "退款日志")!.id)).at(-1)!.text).toBe("改归小周：小林说不是他的，先回到线的主人这里");
    expect((await one<{ title: string }>(app.db, "select title from notifications where user_id='lead' order by at desc,rowid desc limit 1"))!.title).toBe("小林退回了「退款改造」里的 1 件");
    await expect(answerAsk(app, (await cards("wang"))[0].id, { by: "lin", value: { r0: true } })).rejects.toThrow();
  });
  it("三天没答，卡自己收起来，事项照归他", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await propose(); await adopt();
    vi.setSystemTime(Date.now() + 3.1 * 86_400_000); await sweepStaleAsks(app);
    expect(await cards("lin")).toEqual([]);
    expect((await under())[0].user_id).toBe("lin");
  });
});

describe("让助手去拆", () => {
  it("为线的主人排一次只读团队空间的运行，写明已有的和能选的；排着的不再排一次", async () => {
    line = await upsertItem(app, undefined, { kind: "line", spaceId: "team", userId: "owner", title: "对账改造" }, "user"); await addPerson(app, line.id, "lin", {}, "owner");
    const kid = await upsertItem(app, undefined, { spaceId: "team", userId: "owner", title: "出方案" }, "user"); await run(app.db, "update items set parent_id=? where id=?", line.id, kid.id);
    const id = await startBreakdown(app, line, "先拆后端"), r = await getRun(app, id), input = r.input as { task: string; assistantScope: { spaces: string[]; denyTools: string[] } };
    expect(r).toMatchObject({ kind: "agent", spaceId: "team" }); expect(await one(app.db, "select user_id u from runs where id=?", id)).toEqual({ u: "owner" });
    expect(input.assistantScope.spaces).toEqual(["team"]); expect(input.assistantScope.denyTools).toEqual(expect.arrayContaining(["lark_send", "upsert_item", "delegate_code"]));
    expect(input.task).toContain("他说：先拆后端"); expect(input.task).toContain(`- ${kid.id}「出方案」`); expect(input.task).toContain("project（大需求");
    expect(await startBreakdown(app, line)).toBe(id);
    expect((await linePlan(app, line, "owner")).breakdown).toEqual({ proposal: null, run: { id, status: "queued" } });
    // 看完没交表的，线页上还说得出来；交过表的只看表。
    await run(app.db, "update runs set status='done' where id=?", id);
    expect((await linePlan(app, line, "owner")).breakdown).toEqual({ proposal: null, run: { id, status: "done" } });
    await propose({}, "owner", id); await adopt(undefined, "owner");
    expect((await linePlan(app, line, "owner")).breakdown).toEqual({ proposal: null, run: null });
  });
});

describe("升级和并回", () => {
  it("升级以后原来那件挂在新的线下，编号、时间线、单子和材料都在；并回再撤回也都在", async () => {
    const item = await upsertItem(app, undefined, { spaceId: "team", userId: "lin", title: "地址簿去重", detail: "合并重复的地址", sourceRefs: [`src:${doc}#L1`] }, "user");
    await run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'source',?,?)", item.id, doc, now());
    await setItemListening(app, item.id, true);
    const events = (await itemEvents(app, item.id)).length, watching = (await itemContext(app, item.id))!.id;
    const up = await upgrade(app, item.id, "lin");
    expect(up).toMatchObject({ kind: "line", title: "地址簿去重", detail: "合并重复的地址", userId: "lin", spaceId: "team" });
    expect(await sharedLine(app, up.id)).toBeTruthy();
    expect(await getItem(app, item.id)).toMatchObject({ id: item.id, parentId: up.id, status: "open", sourceRefs: [`src:${doc}#L1`] });
    expect((await itemEvents(app, item.id)).length).toBeGreaterThan(events); expect((await itemMaterials(app, item.id)).map(m => m.ref)).toEqual([doc]);
    expect((await itemContext(app, up.id))!.status).toBe("active");
    await expect(() => upgrade(app, item.id, "lin")).rejects.toThrow("它已经在一条线上了");
    // 线上挂过别的材料，并回时抄过来。
    const extra = (await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc/x", title: "方案", text: "一" })).id;
    await run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'source',?,?)", up.id, extra, now());
    expect((await linePlan(app, up, "lin")).fold).toEqual({ id: item.id, title: "地址簿去重" });
    await fold(app, up, "lin");
    expect(await getItem(app, item.id)).toMatchObject({ parentId: null, status: "open" }); expect((await getItem(app, up.id)).status).toBe("cancelled");
    expect((await itemMaterials(app, item.id)).map(m => m.ref).sort()).toEqual([doc, extra].sort());
    expect(await itemContext(app, item.id)).toMatchObject({ status: "active" }); expect((await itemContext(app, item.id))!.id).not.toBe(watching);
    expect(await one(app.db, "select 1 from runs where lane=?", `line-wrap:${up.id}`)).toBeUndefined();
    expect((await foldedFrom(app, await getItem(app, item.id)))!.id).toBe(up.id);
    await unfold(app, item.id, "lin");
    expect((await getItem(app, item.id)).parentId).toBe(up.id); expect((await getItem(app, up.id)).status).toBe("open"); expect((await itemContext(app, up.id))!.status).toBe("active");
  });
  it("线下不止一件不能并回；结束了的、个人空间里的不能升级", async () => {
    const [a, b] = await seqMap(["甲", "乙"], title => upsertItem(app, undefined, { spaceId: "team", userId: "lead", title }, "user"));
    for (const i of [a, b]) await run(app.db, "update items set parent_id=? where id=?", line.id, i.id);
    await expect(() => fold(app, line, "lead")).rejects.toThrow("只剩一件时才能并回");
    await upsertItem(app, b.id, { status: "cancelled" }, "user");
    expect((await fold(app, line, "lead")).id).toBe(a.id);
    await expect(() => upgrade(app, b.id, "lead")).rejects.toThrow();
    await expect(async () => upgrade(app, (await upsertItem(app, undefined, { title: "自己的事", userId: "owner" }, "user")).id, "owner")).rejects.toThrow("只有团队空间里的需求能升级");
  });
});

describe("定级以后自己开始流程", () => {
  it("还在等别的事做完的先不开始", async () => {
    const { startByTier, startWaitsFor } = await import("../../../../src/loops/flows/team/start-asks.ts"), { saveTracking } = await import("../../../../src/context/items/tracking/settings.ts");
    await saveFlow(app, yaml("plain", [{ id: "do", name: "做", by: "owner", done: "confirm" }]), "owner");
    await saveTracking(app, "team", "owner", { autoFlow: true, tiers: [{ ...BUILTIN_TIERS[0], flow: "plain" }, { ...BUILTIN_TIERS[1], flow: "plain" }] });
    const [api, web] = await seqMap(["接口", "前端"], title => upsertItem(app, undefined, { spaceId: "team", userId: "lin", title }, "user"));
    await addLink(app, web.id, api.id, { origin: "manual", by: "lead" });
    await run(app.db, "update items set tier='normal',tier_at=? where id in (?,?)", now(), api.id, web.id);
    for (const i of [api, web]) await startByTier(app, i.id);
    expect([await startWaitsFor(app, api.id), await startWaitsFor(app, web.id)]).toEqual(["lin", null]);
    expect(await tierIdOf(app, web.id)).toBe("normal");
    await upsertItem(app, api.id, { status: "done" }, "user");
    await vi.waitFor(async () => expect(await startWaitsFor(app, web.id)).toBe("lin"));
  });
});
