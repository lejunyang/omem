import { seqFind, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { teamLineOverview } from "../../../../src/context/items/members/line-overview.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { hang } from "../../../../src/context/items/parent.ts";
import { trackingOverview } from "../../../../src/context/items/tracking/overview.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { disputeSignal } from "../../../../src/context/items/tracking/signals/dispute.ts";
import { signalRound } from "../../../../src/context/items/tracking/signals/round.ts";
import type { Standard } from "../../../../src/context/items/tracking/signals/schema.ts";
import { activeSignals, type Signal } from "../../../../src/context/items/tracking/signals/store.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { extend } from "../../../../src/kernel/modules/extension-points.ts";
import { decideProposal, listVisibleProposals, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import { attachObject, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { assessed, breakTickets, buildUrl, installDemo, removeDemo, setAssess, setBuild, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App;
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" }, wang = { id: "xiaowang", name: "小王" };
/** 新出现的提醒，按扩展点说的记下来。 */
const told: { itemId: string; signals: Signal[] }[] = [];
extend("tracking", "signalsAppeared", (_app, { itemId, signals }) => { told.push({ itemId, signals }); });

beforeEach(async () => {
  app = await testApp(); told.length = 0;
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  // 空间角色默认不带“看事项”（别人的）和“看工作线”，这个团队的人都给；小周另外管这个空间。
  const read = ["space.read", "source.write", "memory.write", "items.view", "work.view"];
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: read });
  await saveRole(app, { id: "leader", name: "组长", scope: "space", permissions: [...read, "space.manage", "tracking.manage"] });
  for (const [id, name, role] of [["lead", "小周", "leader"], ["lin", "小林", "teammate"], ["wang", "小王", "teammate"], ["zhao", "小赵", "teammate"]] as const) {
    await createUser(app, { id, name, email: id === "lin" ? "lin@example.com" : null });
    await addMember(app, "team", id, role);
  }
  await signIn(app, "lead");
});
afterEach(async () => {
  vi.restoreAllMocks();
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
  closeVault(app.home);
});

/** 十二月某天北京时间中午；12-19、12-20 是周末。 */
const noon = (day: number, minute = 0) => new Date(Date.UTC(2026, 11, day, 4, minute));
const source = async () => { await syncTeamTarget(app, (await saveSource(app, "team", "lead", { provider: STORIES, target: "shop", readBy: "lead", enabled: true })).id); };
const round = async (at: Date) => { await pollObjects(app, at); await signalRound(app, at); };
const itemOf = async (key: string) => (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=? and home_space='team'", key))!.id;
const rowOf = async (key: string, reader = "lead") => (await seqFind((await trackingOverview(app, "team", reader)).rows, async r => r.item.id === await itemOf(key)))!;
const labels = async (key: string) => (await rowOf(key)).signals.map(s => s.label);
const said = async (key: string) => (await itemEvents(app, await itemOf(key))).filter(e => e.text.includes("提醒")).map(e => e.text);
const standard = (id: string, more: Partial<Standard>): Standard => ({ id, name: id, tone: "warn", who: "stage", when: null, ask: null, ...more });
const own = (...list: Standard[]) => saveTracking(app, "team", "lead", { standards: { own: list, off: [] } });
const stuck = (days: number) => standard("stuck", { name: "停太久", when: { all: [{ field: "stayedDays", op: "gte", value: String(days) }] } });

describe("插件给的提醒", () => {
  it("照插件说的显示，写明来源和找谁；事实没变当天不再问，过一天再问；没有了就消失，时间线一次写一条", async () => {
    setStory(app, "S-1", { title: "列表页导出", assignee: lin, stages: [{ id: "fe", since: "2026-12-10", due: "2026-12-18", owners: [wang] }] });
    await source(); await round(noon(18));
    expect(await labels("S-1")).toEqual([]);
    expect(assessed(app)).toHaveLength(1);
    // 第一次问到的事实：单子自己的，和天数。周末不算。
    expect(assessed(app)[0]).toMatchObject({ key: "S-1", today: "2026-12-18", stayedDays: { fe: 6 }, workflow: { id: "web-requirement" }, facts: { stages: [{ id: "fe" }] }, item: { objects: [], coding: [], notes: [], waitingOn: null } });
    await round(noon(18, 20));
    expect(assessed(app)).toHaveLength(1);
    await round(noon(21));
    expect(assessed(app)).toHaveLength(2);
    expect((await rowOf("S-1")).signals).toMatchObject([{ key: "demoflow:late", label: "延期", tone: "danger", source: "示例交付", detail: "计划 2026-12-18 完成", since: noon(21).toISOString(), asOf: null, people: [{ id: "xiaowang", name: "小王", userId: null }], evidence: [{ text: "7 个工作日前到这一段" }] }]);
    expect(await said("S-1")).toEqual(["有提醒「延期」"]);
    await round(noon(22));
    expect((await rowOf("S-1")).signals).toMatchObject([{ since: noon(21).toISOString() }]);
    setStory(app, "S-1", { stages: [{ id: "qa", since: "2026-12-22" }] });
    await round(noon(22, 30));
    expect(await labels("S-1")).toEqual([]);
    expect(await said("S-1")).toEqual(["有提醒「延期」", "提醒「延期」没有了"]);
    expect(told.map(t => t.signals.map(s => s.label))).toEqual([["延期"]]);
  });
  it("同一件事项上挂着的单子、群里记下的卡点一起给插件；提醒没写人就找当前阶段的负责人", async () => {
    setStory(app, "S-1", { title: "列表页导出", stages: [{ id: "qa", owners: [lin] }] }); setBuild(app, "D-1", { title: "导出接口" });
    await source(); await round(noon(21));
    await attachObject(app, await itemOf("S-1"), buildUrl("D-1"), "lead");
    await recordChange(app, { itemId: await itemOf("S-1"), type: "blocker", summary: "接口文档还没给", origin: "follow" });
    await round(noon(21, 20));
    expect(assessed(app).at(-1)!.item).toMatchObject({ objects: [{ kind: "demoflow:build", label: "开发单", key: "D-1", statusLabel: "开发中", final: false }], notes: [{ kind: "blocker", text: "接口文档还没给" }] });
    expect((await rowOf("S-1")).signals).toMatchObject([{ key: "demoflow:unmerged", label: "还有 1 张开发单没合并", tone: "warn", people: [{ name: "小林", userId: "lin" }] }]);
    // 单子走完了就没有提醒，也不再问。
    setStory(app, "S-1", { status: "online", stages: [] });
    const n = assessed(app).length;
    await round(noon(21, 40));
    expect((await rowOf("S-1")).signals).toEqual([]);
    expect(assessed(app)).toHaveLength(n);
  });
  it("一批读的几张单子，各自的提醒算在各自那件上", async () => {
    for (const key of ["S-1", "S-2", "S-3"]) setStory(app, key, { title: key, stages: [{ id: "fe", due: key === "S-3" ? "2026-12-30" : "2026-12-18" }] });
    await source(); await round(noon(21));
    expect(await seqMap(["S-1", "S-2", "S-3"], labels)).toEqual([["延期"], ["延期"], []]);
  });
  it.each([["throw", "规则服务没有响应"], ["unknown", "没有声明的提醒：whatever"]] as const)("插件答不出来（%s）只记原因：单子照常读，上次给的留着，下次再问", async (mode, why) => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", due: "2026-12-18" }] });
    await source(); await round(noon(21));
    setAssess(app, mode); setStory(app, "S-1", { title: "甲改名", stages: [{ id: "be", due: "2026-12-18" }] });
    await round(noon(21, 20));
    expect(await rowOf("S-1")).toMatchObject({ unreadable: false, objects: [{ title: "甲改名", stages: [{ id: "be" }] }], signals: [{ label: "延期" }] });
    expect(await one<{ signals: string; error: string | null }>(app.db, "select signals,error from flow_objects")).toMatchObject({ error: null, signals: expect.stringContaining(why) });
    setAssess(app); setStory(app, "S-1", { stages: [{ id: "be", due: "2026-12-30" }] });
    await round(noon(21, 40));
    expect(await labels("S-1")).toEqual([]);
  });
  it("插件一直不回，等 5 秒就算了，单子照常读到", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe" }] }); setAssess(app, "hang");
    await source(); await round(noon(21));
    expect((await rowOf("S-1")).readAt).toBe(noon(21).toISOString());
    expect((await one<{ signals: string }>(app.db, "select signals from flow_objects"))!.signals).toContain("给提醒超过 5 秒");
  });
  it("两人各自挂了同一张单子：提醒只算在凭它的事实给出来的那件上", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", due: "2026-12-18" }] });
    await source(); await round(noon(21));
    await signIn(app, "lin");
    const mine = await upsertItem(app, undefined, { title: "小林自己的事", spaceId: "team", userId: "lin" }, "user");
    await attachObject(app, mine.id, "https://demo.example.test/stories/S-1", "lin");
    await round(noon(21, 20));
    const rows = (await trackingOverview(app, "team", "lin")).rows;
    expect(rows.map(r => [r.item.title, r.signals.length])).toEqual(expect.arrayContaining([["小林自己的事", 0], ["甲", 1]]));
  });
});

describe("团队的标准", () => {
  it("固定条件：命中的显示并找阶段负责人，不命中的没有；停了几天按工作日", async () => {
    // 18 日周五到 21 日周一只过了一个工作日。
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", since: "2026-12-14", owners: [lin] }, { id: "be", since: "2026-12-18", owners: [wang] }] });
    setStory(app, "S-2", { title: "乙", stages: [{ id: "fe", since: "2026-12-18", owners: [lin] }] });
    await own(stuck(5));
    await source(); await round(noon(21));
    expect((await seqFind((await trackingOverview(app, "team", "lead", noon(21).getTime())).rows, async r => r.item.id === await itemOf("S-2")))!.stages[0].stayedDays).toBe(1);
    expect([await labels("S-1"), await labels("S-2")]).toEqual([["停太久"], []]);
    expect((await rowOf("S-1")).signals).toMatchObject([{ key: "team:stuck", source: "团队标准", tone: "warn", people: [{ userId: "lin" }], evidence: [{ text: expect.stringContaining("前端开发（研发），停了 5 个工作日") }, { text: expect.stringContaining("后端开发") }] }]);
    expect((await rowOf("S-1")).signals[0].people).toHaveLength(1);
    // 写“不是”看的是整件：同时在前端和后端的，不算“不在前端”。
    await own(standard("away", { when: { all: [{ not: { field: "stage", op: "in", value: ["fe"] } }] } }));
    await signalRound(app, noon(21, 5));
    expect([await labels("S-1"), await labels("S-2")]).toEqual([[], []]);
  });
  it("条件里能写列、日期、关联的单子、卡点、多久没进展；字段算不出来就不算命中，写“不是”也一样", async () => {
    setStory(app, "S-1", { title: "甲", assignee: lin, dueAt: "2026-12-23", people: [{ ...wang, role: "测试" }], stages: [{ id: "qa", owners: [lin] }], blockers: [{ reason: "等设计稿", waitingOn: "小王" }] });
    setStory(app, "S-2", { title: "乙", assignee: lin, stages: [{ id: "fe" }] });
    await source(); await round(noon(21));
    const line = await upsertItem(app, undefined, { title: "导出这条线", kind: "line", spaceId: "team", userId: "zhao" }, "user");
    await addPerson(app, line.id, "lin", {}, "zhao"); await hang(app, await itemOf("S-1"), line.id);
    await run(app.db, "update item_events set at='2026-12-01T00:00:00.000Z'"); await run(app.db, "update items set updated_at='2026-12-01T00:00:00.000Z'");
    await own(
      standard("due", { who: "role", role: "测试", when: { all: [{ field: "dueIn", op: "lte", value: "2" }, { not: { field: "linked", op: "in", value: ["demoflow:build"] } }] } }),
      standard("blocked", { who: "line", when: { all: [{ field: "blocked", op: "is", value: true }, { field: "waiting", op: "is", value: true }, { field: "column", op: "in", value: ["测试"] }] } }),
      standard("quiet", { who: "owner", when: { any: [{ field: "quietDays", op: "gte", value: "10" }, { field: "dueIn", op: "lte", value: "-1" }] } }),
      standard("nodate", { when: { all: [{ field: "stageDueIn", op: "lte", value: "100" }] } }),
    );
    await signalRound(app, noon(21));
    expect((await rowOf("S-1")).signals.map(s => [s.label, s.people.map(p => p.name)])).toEqual([["due", ["小王"]], ["blocked", ["小赵"]], ["quiet", ["小林"]]]);
    expect(await labels("S-2")).toEqual(["quiet"]);
    // 挂上开发单以后不再是“没有”。
    setBuild(app, "D-1", {}); await signIn(app, "lin"); await attachObject(app, await itemOf("S-1"), buildUrl("D-1"), "lin");
    await signalRound(app, noon(21, 5));
    expect(await labels("S-1")).not.toContain("due");
  });
  it("一句话的走判断方案：一件需求的几条一次问完；事实没变不重复问，过一个工作日、事实变了、改了问法才重问", async () => {
    vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
    const asked: string[][] = [];
    let yes = "scope";
    vi.spyOn(decision, "decideMany").mockImplementation(async (_app, material, questions, opts) => {
      asked.push(Object.keys(questions)); expect(opts.task).toBe("tracking-signals"); expect(JSON.stringify(material)).toContain("前端开发（研发）");
      return Object.fromEntries(Object.keys(questions).map(id => [id, { choice: id === yes ? "yes" : "no", probabilities: { yes: id === yes ? 0.9 : 0.1, no: id === yes ? 0.1 : 0.9 }, confidence: null, by: "测试模型" }]));
    });
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", since: "2026-12-17", owners: [lin] }] });
    const scope = standard("scope", { name: "范围变大", ask: "是不是做着做着又加了东西？" }), wait = standard("wait", { name: "没人管", ask: "是不是没人在推进？" });
    await own(scope, wait);
    await source(); await round(noon(18));
    expect(asked).toEqual([["scope", "wait"]]);
    expect((await rowOf("S-1")).signals).toMatchObject([{ key: "team:scope", label: "范围变大", detail: "“是不是做着做着又加了东西？”答是，把握 90%", people: [{ userId: "lin" }] }]);
    expect(await all(app.db, "select distinct task,ref from decisions")).toEqual([{ task: "tracking-signals", ref: await itemOf("S-1") }]);
    await round(noon(18, 20)); await round(noon(20));
    expect(asked).toHaveLength(1);
    await round(noon(21));
    expect(asked).toHaveLength(2);
    yes = "wait"; setStory(app, "S-1", { stages: [{ id: "fe", since: "2026-12-17", owners: [wang] }] });
    await round(noon(21, 20));
    expect(asked).toHaveLength(3);
    expect(await labels("S-1")).toEqual(["没人管"]);
    // 只改名字和颜色不重问，改了问法才问。
    await own({ ...wait, name: "没人推", tone: "danger" });
    await signalRound(app, noon(21, 25));
    expect((await rowOf("S-1")).signals).toMatchObject([{ label: "没人推", tone: "danger" }]);
    expect(asked).toHaveLength(3);
    await own({ ...wait, ask: "这一周是不是没人在推进？" });
    await signalRound(app, noon(21, 30));
    expect(asked.at(-1)).toEqual(["wait"]);
  });
  it("一句话的没问成：原来的提醒留着，一小时后再试", async () => {
    vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
    const ask = vi.spyOn(decision, "decideMany").mockImplementation(async (_a, _m, q) => Object.fromEntries(Object.keys(q).map(id => [id, { choice: "yes", probabilities: { yes: 0.95, no: 0.05 }, confidence: null, by: "测试模型" }])));
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe" }] });
    await own(standard("wait", { name: "没人管", ask: "是不是没人在推进？" }));
    await source(); await round(noon(21));
    ask.mockRejectedValue(new Error("超时"));
    setStory(app, "S-1", { stages: [{ id: "be" }] });
    await round(noon(21, 20)); await round(noon(21, 40));
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await labels("S-1")).toEqual(["没人管"]);
    await round(noon(21, 90));
    expect(ask).toHaveBeenCalledTimes(3);
  });
  it("插件和团队都给：都显示、各写来源；能单独关掉插件的一种；单子动了只写一条", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", since: "2026-12-10", due: "2026-12-18" }] });
    await own(stuck(5));
    await source(); await round(noon(21));
    expect((await rowOf("S-1")).signals.map(s => [s.label, s.source])).toEqual([["延期", "示例交付"], ["停太久", "团队标准"]]);
    expect(await said("S-1")).toEqual(["有提醒「延期」「停太久」"]);
    await saveTracking(app, "team", "lead", { standards: { own: [stuck(5)], off: ["demoflow:late"] } });
    await signalRound(app, noon(21, 5));
    expect(await labels("S-1")).toEqual(["停太久"]);
  });
  it("谁都没给判断时没有提醒；事项结束后提醒跟着没有", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", since: "2026-12-01" }] });
    await source(); await round(noon(21));
    expect((await rowOf("S-1")).signals).toEqual([]);
    expect(await all(app.db, "select * from item_signals")).toEqual([]);
    await own(stuck(5)); await signalRound(app, noon(21));
    expect(await activeSignals(app, "team")).toHaveLength(1);
    await upsertItem(app, await itemOf("S-1"), { status: "done" }, "user");
    await signalRound(app, noon(21, 5));
    expect(await activeSignals(app, "team")).toEqual([]);
    expect(await said("S-1")).toEqual(["有提醒「停太久」"]);
  });
});

describe("读不到、看不到", () => {
  it("读不到的单子不给新提醒，旧的标数据截至几点", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", since: "2026-12-10", due: "2026-12-18", owners: [lin] }] });
    await source(); await round(noon(18));
    breakTickets(app, ["S-1"]);
    await round(noon(18, 20)); await round(noon(18, 40));
    await own(stuck(2));
    await round(noon(21));
    // 过了计划日期、停得够久，但都是凭 18 日的数据。
    expect(await rowOf("S-1")).toMatchObject({ unreadable: true, signals: [] });
    breakTickets(app, []); await round(noon(21, 90));
    expect(await labels("S-1")).toEqual(["延期", "停太久"]);
    breakTickets(app, ["S-1"]);
    await round(noon(22)); await round(noon(22, 20));
    expect((await rowOf("S-1")).signals.map(s => [s.label, s.asOf])).toEqual([["延期", noon(21, 90).toISOString()], ["停太久", noon(21, 90).toISOString()]]);
    expect((await activeSignals(app, "team")).map(a => [a.signal.label, a.asOf, a.signal.people.map(p => p.userId)])).toEqual([["延期", noon(21, 90).toISOString(), ["lin"]], ["停太久", noon(21, 90).toISOString(), ["lin"]]]);
  });
  it("打不开事项的人只看到叫什么、谁给的，看不到说明、依据和找谁；线的近况里带着提醒", async () => {
    await addMember(app, "team", "wang", "editor");
    setStory(app, "S-1", { title: "甲", assignee: lin, stages: [{ id: "fe", since: "2026-12-10", due: "2026-12-18", owners: [lin] }] });
    await source(); await round(noon(21));
    expect((await rowOf("S-1", "wang")).signals).toMatchObject([{ label: "延期", source: "示例交付", detail: null, people: [], evidence: [] }]);
    expect((await rowOf("S-1", "zhao")).signals).toMatchObject([{ detail: "计划 2026-12-18 完成", people: [{ name: "小林" }] }]);
    const line = await upsertItem(app, undefined, { title: "导出这条线", kind: "line", spaceId: "team", userId: "lead" }, "user");
    await addPerson(app, line.id, "lin", {}, "lead"); await hang(app, await itemOf("S-1"), line.id);
    expect((await teamLineOverview(app, line.id, "lead")).signals).toMatchObject({ [await itemOf("S-1")]: [{ label: "延期" }] });
  });
});

describe("说“不对”", () => {
  const caller = { userId: "lead", runId: null };
  const pending = async () => (await listVisibleProposals(app, caller, { kind: "tracking-standard", state: "pending", limit: 10 })).entries;
  it("同一条攒够三次提一条改标准的提议给团队管理者；采纳后标准改成那几次之外，能撤销", async () => {
    for (const [key, since] of [["S-1", "2026-12-14"], ["S-2", "2026-12-15"], ["S-3", "2026-12-16"]]) setStory(app, key, { title: key, stages: [{ id: "fe", since }] });
    await own(stuck(3));
    await source(); await round(new Date());
    const say = async (user: string, key: string) => disputeSignal(app, "team", user, { itemId: await itemOf(key), signal: "team:stuck" });
    await say("lin", "S-1"); await say("lin", "S-1");
    expect((await rowOf("S-1", "lin")).signals).toMatchObject([{ canDispute: true, disputed: true }]);
    expect((await rowOf("S-1", "wang")).signals).toMatchObject([{ disputed: false }]);
    await say("wang", "S-2");
    expect(await pending()).toEqual([]);
    const most = Math.max(...await seqMap(["S-1", "S-2", "S-3"], async k => (await rowOf(k)).stages[0].stayedDays!));
    await say("lin", "S-3");
    const [p] = await pending();
    expect(p).toMatchObject({ title: "改一下提醒标准「停太久」", origin: { type: "host" }, change: { before: { id: "stuck" }, after: { when: { all: [{ value: String(most + 1) }] } } } });
    const detail = await readProposalDetail(app, caller, p.ref);
    expect(detail.diff[0]).toEqual({ label: "标准", before: "在一个阶段停了至少 3 个工作日", after: `在一个阶段停了至少 ${most + 1} 个工作日` });
    expect(detail.diff[1].after).toContain("小王说《S-2》不对");
    // 组员决定不了；已经有一条等着时不再提。
    expect((await listVisibleProposals(app, { userId: "wang", runId: null }, { kind: "tracking-standard", limit: 10 })).entries).toEqual([]);
    await say("zhao", "S-1");
    expect(await pending()).toHaveLength(1);
    const now = async () => (await readProposalDetail(app, caller, p.ref)).proposal;
    await decideProposal(app, caller, p.ref, { action: "adopt", version: (await now()).version });
    const value = async () => (JSON.parse((await one<{ settings: string }>(app.db, "select settings from spaces where id='team'"))!.settings).tracking.standards.own[0].when.all[0].value);
    expect(await value()).toBe(String(most + 1));
    await decideProposal(app, caller, p.ref, { action: "undo", version: (await now()).version });
    expect(await value()).toBe("3");
  });
  it("插件的提议关掉这一种；一句话的把说不对的几次写成例外", async () => {
    vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
    vi.spyOn(decision, "decideMany").mockImplementation(async (_a, _m, q) => Object.fromEntries(Object.keys(q).map(id => [id, { choice: "yes", probabilities: { yes: 0.95, no: 0.05 }, confidence: null, by: "测试模型" }])));
    await own(standard("wait", { name: "没人管", ask: "是不是没人在推进？" }));
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe", due: "2020-01-01" }] });
    await source(); await round(new Date());
    for (const user of ["lin", "wang", "zhao"]) for (const signal of ["demoflow:late", "team:wait"]) await disputeSignal(app, "team", user, { itemId: await itemOf("S-1"), signal });
    const list = await pending();
    expect(list.map(p => p.title).sort()).toEqual(["不再给「延期」这种提醒", "改一下提醒标准「没人管」"].sort());
    expect((list.find(p => p.title.startsWith("改"))!.change as { after: Standard }).after.ask).toMatch(/^是不是没人在推进？（下面这几种不算：.*前端开发/);
    const off = list.find(p => p.title.startsWith("不再"))!;
    await decideProposal(app, caller, off.ref, { action: "adopt", version: off.version });
    await signalRound(app);
    expect(await labels("S-1")).toEqual(["没人管"]);
  });
});
