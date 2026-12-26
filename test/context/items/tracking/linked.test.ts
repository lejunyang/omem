import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { syncItemProviders, syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { trackingOverview } from "../../../../src/context/items/tracking/overview.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { spaceFacts } from "../../../../src/context/items/tracking/signals/facts.ts";
import { signalRound } from "../../../../src/context/items/tracking/signals/round.ts";
import { activeSignals, type Signal } from "../../../../src/context/items/tracking/signals/store.ts";
import { addLocalMaterials, materialsBrief, removeMaterials } from "../../../../src/context/items/work/materials.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { extend, extensions } from "../../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { registerObject } from "../../../../src/kernel/modules/plugins/catalog/objects.ts";
import { setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { attachObject, detachObject, itemObjects, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { assessed, breakTickets, buildUrl, installDemo, reads, releaseUrl, removeDemo, setBuild, setRelease, setStory, signIn, signOut, STORIES, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App;
const told: { itemId: string; signals: Signal[] }[] = [];
extend("tracking", "signalsAppeared", (_app, { itemId, signals }) => { told.push({ itemId, signals }); });
const build = (key: string) => ({ kind: "build", key, title: `开发单 ${key}`, url: buildUrl(key) }), release = (key: string) => ({ kind: "release", key, title: `发布单 ${key}`, url: releaseUrl(key) });
const later = (min: number) => new Date(Date.now() + min * 60_000);
const source = async (readBy = "lead") => (await saveSource(app, "team", "lead", { provider: STORIES, target: "shop", readBy, enabled: true })).id;
const itemOf = async (key: string) => (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=? and home_space='team'", key))!.id;
/** 事项上挂着的，各写跟着哪张来的，先挂的在前。 */
const on = async (itemId: string) => (await all<{ key: string; up: string | null }>(app.db, "select o.key,u.key up from item_materials m join flow_objects o on o.id=m.ref left join flow_objects u on u.id=m.via where m.item_id=? and m.kind='object' order by m.id", itemId)).map(r => (r.up ? `${r.key}←${r.up}` : r.key));
const objectOf = async (itemId: string, title: string) => (await itemObjects(app, itemId, "owner")).find(o => o.title === title)!;
const rowOf = async (itemId: string) => (await trackingOverview(app, "team", "lead")).rows.find(r => r.item.id === itemId)!;
const said = async (itemId: string) => (await itemEvents(app, itemId)).filter(e => e.actor === "host").map(e => e.text);
const lastRead = (key: string) => reads(app).findLast(r => (Array.isArray(r.what) ? r.what.includes(key) : r.what === key));

beforeEach(async () => {
  app = await testApp(); told.length = 0;
  await installDemo(app, { follows: true });
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: ["space.read", "source.write", "memory.write", "items.view", "work.view"] });
  for (const [id, name] of [["lead", "小周"], ["lin", "小林"], ["wang", "小王"]] as const) { await createUser(app, { id, name, email: `${id}@example.com` }); await addMember(app, "team", id, "teammate"); }
  for (const id of ["lead", "lin"]) await signIn(app, id);
  for (const key of ["D-1", "D-2", "D-3"]) setBuild(app, key, { title: `接口 ${key}` });
  setRelease(app, "R-1", { title: "一月第一版", stages: [{ id: "approve" }] });
  setStory(app, "S-1", { title: "列表页导出", assignee: { id: "xiaolin", name: "小林", email: "lin@example.com" }, stages: [{ id: "fe" }], links: [build("D-1"), build("D-2"), release("R-1")] });
});
afterEach(async () => {
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
  closeVault(app.home);
});
/** 订阅进来、读完一轮。 */
async function pulled() {
  await syncTeamTarget(app, await source()); await pollObjects(app);
  return itemOf("S-1");
}
/** 小林在团队空间里自己建的一件，自己挂上一张。 */
async function own(url: string, title = "小林手上的事") {
  const id = (await upsertItem(app, undefined, { title, spaceId: "team", userId: "lin" }, "user")).id;
  await attachObject(app, id, url, "lin");
  return id;
}

describe("关联的单子自动挂上", () => {
  it("读完需求单，两张开发单和一张发布单都在这件事项上，同一轮就读到；看板仍按需求单分列", async () => {
    const id = await pulled();
    expect(await on(id)).toEqual(["S-1", "D-1←S-1", "D-2←S-1", "R-1←S-1"]);
    expect((await itemObjects(app, id, "lead")).map(o => [o.label, o.title, o.statusLabel, o.follows?.title ?? null])).toEqual([
      ["需求单", "列表页导出", "进行中", null], ["开发单", "接口 D-1", "开发中", "列表页导出"], ["开发单", "接口 D-2", "开发中", "列表页导出"], ["发布单", "一月第一版", "发布中", "列表页导出"]]);
    expect(await rowOf(id)).toMatchObject({ columns: ["研发"], stages: [{ id: "fe" }], unreadable: false, readAt: expect.any(String), item: { canEdit: false },
      objects: [{ own: true, follows: null }, { own: false, follows: { kindLabel: "需求单", title: "列表页导出" } }, {}, {}] });
    expect(await said(id)).toEqual(["跟着需求单《列表页导出》挂上开发单《开发单 D-1》、开发单《开发单 D-2》、发布单《发布单 R-1》"]);
    await pollObjects(app, later(20)); await syncItemProviders(app);
    expect(await on(id)).toHaveLength(4);
    expect(await said(id)).toHaveLength(1);
  });
  it("不是导入来的事项：看板看人挂上的那张，那张走完了也不跳到开发单的列", async () => {
    const id = await own(storyUrl("S-1")); await pollObjects(app);
    expect(await on(id)).toEqual(["S-1", "D-1←S-1", "D-2←S-1", "R-1←S-1"]);
    expect((await rowOf(id)).columns).toEqual(["研发"]);
    setStory(app, "S-1", { status: "online", stages: [] }); await pollObjects(app, later(20));
    expect((await rowOf(id)).columns).toEqual(["已上线"]);
  });
  it("发布单里列着的别的需求单、开发单不跟进来；只往下跟两层", async () => {
    for (let n = 2; n <= 6; n++) setStory(app, `S-${n}`, { title: `需求 ${n}`, project: "other" });
    setRelease(app, "R-1", { links: [...[1, 2, 3, 4, 5, 6].map(n => ({ kind: "story", key: `S-${n}` })), build("D-3")] });
    setRelease(app, "R-2", { title: "一月第二版", links: [build("D-3")] });
    setBuild(app, "D-1", { links: [{ kind: "story", key: "S-6" }, build("D-3"), release("R-2")] });
    const id = await pulled(); await pollObjects(app, later(20));
    expect(await on(id)).toEqual(["S-1", "D-1←S-1", "D-2←S-1", "R-1←S-1", "R-2←D-1"]);
  });
  it("需求单里去掉一张开发单：下次读完撤下它和跟着它来的；人挂的那张还在", async () => {
    setBuild(app, "D-1", { links: [release("R-2")] }); setRelease(app, "R-2", { title: "一月第二版" });
    const id = await pulled();
    await attachObject(app, id, buildUrl("D-2"), "lin");
    expect(await on(id)).toEqual(["S-1", "D-1←S-1", "D-2", "R-1←S-1", "R-2←D-1"]);
    setStory(app, "S-1", { links: [release("R-1")] }); await pollObjects(app, later(20));
    expect(await on(id)).toEqual(["S-1", "D-2", "R-1←S-1"]);
    expect((await said(id)).at(-1)).toBe("撤下跟着来的开发单《接口 D-1》、发布单《一月第二版》：外部系统里不再关联了");
    // 换了一张带着它来的，不撤也不重复。
    setStory(app, "S-1", { links: [build("D-1"), release("R-2")] }); await pollObjects(app, later(40));
    setStory(app, "S-1", { links: [build("D-1")] }); await pollObjects(app, later(60));
    expect(await on(id)).toEqual(["S-1", "D-2", "D-1←S-1", "R-2←D-1"]);
  });
  it("这次没查到有哪些关联：跟着来的都留着，别的照常更新；给空数组才撤下", async () => {
    const id = await pulled(), all = await on(id);
    setStory(app, "S-1", { links: undefined, title: "列表页导出改名了" }); await pollObjects(app, later(20));
    expect(await on(id)).toEqual(all);
    expect((await itemObjects(app, id, "lead"))[0].title).toBe("列表页导出改名了");
    expect(await said(id)).toHaveLength(1);
    setStory(app, "S-1", { links: [] }); await pollObjects(app, later(40));
    expect(await on(id)).toEqual(["S-1"]);
  });
  it("有人摘掉过的，再读也不回来；从材料里摘和从外部状态里摘一样", async () => {
    const id = await pulled();
    expect(await detachObject(app, id, (await objectOf(id, "接口 D-1")).id, "lin")).toEqual({ removed: true });
    await removeMaterials(app, id, [`object:${(await objectOf(id, "接口 D-2")).id}`], "lin", "user");
    await pollObjects(app, later(20));
    expect(await on(id)).toEqual(["S-1", "R-1←S-1"]);
    // 自己又挂上的算人挂的。
    await attachObject(app, id, buildUrl("D-1"), "lin"); await pollObjects(app, later(40));
    expect(await on(id)).toEqual(["S-1", "R-1←S-1", "D-1"]);
  });
  it("把需求单摘掉，跟着它来的一起撤下", async () => {
    const id = await own(storyUrl("S-1")); await attachObject(app, id, buildUrl("D-2"), "lin");
    await detachObject(app, id, (await objectOf(id, "列表页导出")).id, "lin");
    expect(await on(id)).toEqual(["D-2"]);
    expect((await said(id)).at(-1)).toContain("带它们来的单子摘掉了");
  });
  it("一件事项最多跟 20 张，写明还有几张没跟；空出名额再补上", async () => {
    const keys = Array.from({ length: 23 }, (_, n) => `E-${n}`);
    for (const key of keys) setBuild(app, key, { title: key });
    setStory(app, "S-1", { links: keys.map(build) });
    const id = await pulled();
    expect(await on(id)).toHaveLength(21);
    expect((await objectOf(id, "列表页导出")).leftOut).toBe(3);
    expect((await rowOf(id)).objects[0]).toMatchObject({ leftOut: 3 });
    await detachObject(app, id, (await objectOf(id, "E-0")).id, "lin");
    expect(await on(id)).toHaveLength(21);
    expect((await objectOf(id, "列表页导出")).leftOut).toBe(2);
  });
  it("只在团队空间里跟：个人空间、候选、没声明往下跟的都不跟", async () => {
    const mine = (await upsertItem(app, undefined, { title: "自己的事", spaceId: "personal-lin", userId: "lin" }, "user")).id;
    await attachObject(app, mine, storyUrl("S-1"), "lin");
    const maybe = (await upsertItem(app, undefined, { title: "候选", spaceId: "team", userId: "lin", status: "candidate" }, "user")).id;
    await attachObject(app, maybe, storyUrl("S-1"), "lin");
    await pollObjects(app, later(20));
    expect([await on(mine), await on(maybe)]).toEqual([["S-1"], ["S-1"]]);
    removeDemo(); await installDemo(app);
    const id = await own(storyUrl("S-1"));
    expect(await on(id)).toEqual(["S-1"]);
  });
  it("事项结束以后停在结束时的样子，不再增减", async () => {
    const id = await pulled();
    await upsertItem(app, id, { status: "done" }, "user");
    setStory(app, "S-1", { links: [build("D-3")] }); await pollObjects(app, later(20));
    expect(await on(id)).toEqual(["S-1", "D-1←S-1", "D-2←S-1", "R-1←S-1"]);
  });
  it("follows 写错时说清楚", () => {
    const def = { kind: "story", label: "需求单", match: () => null, read: async () => ({ title: "", status: "open", link: "" }), statuses: { open: "进行中" }, final: [] };
    for (const follows of [["story"], ["Bad"], "build"]) expect(() => registerObject("probe", { ...def, follows: follows as string[] })).toThrow("follows");
    registerObject("probe", { ...def, follows: ["build", "github:pull-request"] })();
  });
});

describe("用谁的登录，停用和关掉", () => {
  it("和它跟着的那张用同一个人的登录；他的登录断了全都标读不到，状态不动，不换人", async () => {
    setBuild(app, "D-1", { links: [release("R-2")] }); setRelease(app, "R-2", { title: "一月第二版" });
    await signIn(app, "wang", ["lead"]);
    await syncTeamTarget(app, await source("wang")); await pollObjects(app);
    const id = await itemOf("S-1");
    for (const key of ["S-1", "D-1", "D-2", "R-1", "R-2"]) expect(lastRead(key)).toMatchObject({ by: "wang", for: "lead" });
    await signOut(app, "wang"); setBuild(app, "D-1", { status: "merged" });
    const n = reads(app).length;
    await pollObjects(app, later(20));
    expect((await itemObjects(app, id, "lead")).map(o => [o.title, o.status, o.unreadable])).toEqual([["列表页导出", "active", true], ["接口 D-1", "open", true], ["接口 D-2", "open", true], ["一月第一版", "open", true], ["一月第二版", "open", true]]);
    expect(reads(app)).toHaveLength(n);
    expect(await on(id)).toHaveLength(5);
  });
  it("跟着来的有一张读不到：标在它自己身上，不算整件读不到，别的提醒照常", async () => {
    const id = await pulled();
    setBuild(app, "D-2", { fields: [{ label: "流水线", value: "失败" }] }); breakTickets(app, ["D-1"]);
    for (const min of [20, 40]) { await pollObjects(app, later(min)); await signalRound(app, later(min)); }
    const row = await rowOf(id);
    expect(row).toMatchObject({ unreadable: false, readAt: expect.any(String) });
    expect(row.objects.map(o => [o.key, !!o.unreadable])).toEqual([["S-1", false], ["D-1", true], ["D-2", false], ["R-1", false]]);
    expect((await activeSignals(app, "team")).map(s => [s.signal.label, s.asOf])).toEqual([["流水线失败", null]]);
    // 说这条提醒的那张自己读不到了，才标是凭旧数据说的；需求单读不到，全都算。
    breakTickets(app, ["D-1", "D-2"]); for (const min of [60, 80]) await pollObjects(app, later(min));
    expect((await activeSignals(app, "team"))[0].asOf).not.toBeNull();
    breakTickets(app, ["S-1"]); for (const min of [140, 160, 230]) await pollObjects(app, later(min));
    expect((await activeSignals(app, "team"))[0].asOf).not.toBeNull();
    expect((await rowOf(id)).unreadable).toBe(true);
  });
  it("自己挂上的那张用事项主人的登录，跟着来的也是", async () => {
    const id = await own(storyUrl("S-1")); await pollObjects(app);
    expect(await on(id)).toHaveLength(4);
    for (const key of ["S-1", "D-1", "R-1"]) expect(lastRead(key)).toMatchObject({ by: "lin", for: "lin" });
  });
  it("关了团队跟踪：不增不减，跟着来的不再读；打开以后接着跟，不重复", async () => {
    const id = await own(storyUrl("S-1")); await attachObject(app, id, buildUrl("D-2"), "lin"); await pollObjects(app);
    app.config.modules.disabled = ["tracking"]; syncModules(app.config);
    setStory(app, "S-1", { links: [build("D-2"), build("D-3")] }); setBuild(app, "D-1", { status: "merged" });
    const n = reads(app).length;
    await pollObjects(app, later(20));
    expect(await on(id)).toEqual(["S-1", "D-1←S-1", "D-2", "R-1←S-1"]);
    expect(new Set(reads(app).slice(n).flatMap(r => r.what))).toEqual(new Set(["S-1", "D-2"]));
    app.config.modules.disabled = []; syncModules(app.config);
    await pollObjects(app, later(40));
    expect(await on(id)).toEqual(["S-1", "D-2", "D-3←S-1"]);
  });
  it("插件停用再打开：人挂的不丢，跟着来的不重复", async () => {
    const id = await own(storyUrl("S-1")); await attachObject(app, id, buildUrl("D-2"), "lin"); await pollObjects(app);
    const before = await on(id);
    await setPluginEnabled(app, "demoflow", false);
    await pollObjects(app, later(20));
    // 停用着的时候有人摘掉一张，别的不受影响。
    await detachObject(app, id, (await itemObjects(app, id, "lin")).find(o => o.title === "一月第一版")!.id, "lin");
    expect(await on(id)).toEqual(before.filter(k => !k.startsWith("R-1")));
    await setPluginEnabled(app, "demoflow", true);
    await pollObjects(app, later(40));
    expect(await on(id)).toEqual(before.filter(k => !k.startsWith("R-1")));
  });
  it("没登记的类型：有 label 写它，没有写“关联”，不露出内部的类型名，也不挂上", async () => {
    setStory(app, "S-1", { links: [{ kind: "merge-request", key: "!7", label: "合并请求", title: "导出接口" }, { kind: "design", key: "x-1" }] });
    const id = await pulled();
    expect((await rowOf(id)).objects[0].links).toMatchObject([{ kindLabel: "合并请求", title: "导出接口" }, { kindLabel: "关联", title: "x-1" }]);
    expect(await on(id)).toEqual(["S-1"]);
  });
});

describe("提醒", () => {
  const broken = { fields: [{ label: "流水线", value: "失败" }] };
  const round = async (min: number) => { await pollObjects(app, later(min)); await signalRound(app, later(min)); };
  const shown = async (id: string) => (await rowOf(id)).signals.map(s => s.label);
  it("开发单流水线失败，事项上出一条提醒；两张都失败是两条", async () => {
    const id = await pulled(); await round(1);
    expect(await shown(id)).toEqual([]);
    setBuild(app, "D-1", broken); await round(20);
    expect(await shown(id)).toEqual(["流水线失败"]);
    setBuild(app, "D-2", broken); await round(40);
    expect(await shown(id)).toEqual(["流水线失败", "流水线失败"]);
    expect(told.map(t => [t.itemId, t.signals.length])).toEqual([[id, 1], [id, 1]]);
    // 跟着来的单子的事实也交给需求单的 assess。
    setStory(app, "S-1", { stages: [{ id: "qa" }] }); await round(60);
    expect(assessed(app).at(-1)!.item.objects.map(o => o.key)).toEqual(["D-1", "D-2", "R-1"]);
    expect(await shown(id)).toContain("还有 2 张开发单没合并");
    // 团队标准的条件也看得到它们的状态。
    expect((await spaceFacts(app, "team", new Date()))[0].values.linkedStatus).toEqual(["demoflow:build/open", "demoflow:release/open"]);
  });
  it("几件需求共用一张开发单：每件上都有它的提醒，其中一件结束了别的照样有", async () => {
    setStory(app, "S-2", { title: "详情页导出", links: [build("D-1")] }); setBuild(app, "D-1", broken);
    const id = await pulled(), other = await itemOf("S-2"); await round(1);
    expect([await shown(id), await shown(other)]).toEqual([["流水线失败"], ["流水线失败"]]);
    // 别人自己的事项上手动挂的，不是同一个人的登录，看不到。
    const mine = await own(buildUrl("D-1")); await round(20);
    expect(await shown(mine)).toEqual([]);
    for (const [min, done] of [[40, id], [60, null]] as const) { if (done) await upsertItem(app, done, { status: "done" }, "user"); await round(min); }
    expect([await shown(id), await shown(other)]).toEqual([[], ["流水线失败"]]);
  });
  it.each([["需求单先说", "S-1", "D-1"], ["开发单先说", "D-1", "S-1"]] as const)("需求单和开发单都说流水线失败（%s）：一直只有一条，只提醒一次", async (_name, first, second) => {
    const set = (key: string, fields: { label: string; value: string }[]) => (key === "S-1" ? setStory : setBuild)(app, key, { fields });
    const id = await pulled(); await round(1);
    set(first, broken.fields); await round(20);
    set(second, broken.fields); await round(40);
    expect(await shown(id)).toEqual(["流水线失败"]);
    set(first, []); await round(60);
    expect(await shown(id)).toEqual(["流水线失败"]);
    set(second, []); await round(80);
    expect(await shown(id)).toEqual([]);
    expect(told).toHaveLength(1);
    expect((await said(id)).filter(t => t.includes("提醒"))).toEqual(["有提醒「流水线失败」", "提醒「流水线失败」没有了"]);
  });
});

it("100 件需求、每件 4 张关联单子：头三轮读全，之后每张最多隔 20 分钟，需求单不被挤后；到终态的不再读，别的空间不受影响", async () => {
  const seen: { at: number; kind: string; key: string }[] = [], shipped = new Set<string>();
  let clock = 0;
  const kind = (name: string, links: (key: string) => { kind: string; key: string }[], follows?: string[]) => registerObject("demoflow", {
    kind: name, label: name, match: () => null, read: async () => { throw new Error("要成批读"); }, statuses: { open: "进行中", done: "完成" }, final: ["done"], follows,
    readMany: async (_ctx, keys) => keys.map(key => { seen.push({ at: clock, kind: name, key }); return { key, state: { title: key, status: shipped.has(key) ? "done" : "open", link: "https://demo.example.test/x", facts: { links: links(key) } } }; }),
  });
  const undo = [kind("need", key => [0, 1, 2, 3].map(n => ({ kind: "task", key: `${key}/${n}` })), ["task"]), kind("task", () => [])];
  await createSpace(app, { id: "other", name: "项目 B", kind: "project" }); await addMember(app, "other", "lin", "teammate");
  const place = async (spaceId: string, key: string) => {
    const itemId = (await upsertItem(app, undefined, { title: key, spaceId, userId: "lin" }, "user")).id;
    for (const attach of extensions("importedObject")) await attach(app, { itemId, kind: "demoflow:need", key, title: key, link: "" });
  };
  for (let n = 0; n < 100; n++) await place("team", `N-${n}`);
  await place("other", "O-1");
  const start = Date.now(), round = async (min: number) => { clock = min; await pollObjects(app, new Date(start + min * 60_000)); return seen.filter(r => r.at === min && !r.key.startsWith("O-")).length; };
  try {
    expect([await round(0), await round(5), await round(10)]).toEqual([200, 200, 100]);
    expect(new Set(seen.map(r => r.key)).size).toBe(505);
    expect(seen.filter(r => r.at === 0 && r.key.startsWith("O-"))).toHaveLength(5);
    for (let min = 15; min <= 60; min += 5) await round(min);
    const gaps = (name: string) => [...new Set(seen.filter(r => r.kind === name && !r.key.startsWith("O-")).map(r => r.key))].map(key => {
      const times = seen.filter(r => r.key === key).map(r => r.at);
      return Math.max(...times.slice(1).map((t, i) => t - times[i]));
    });
    expect(new Set(gaps("need"))).toEqual(new Set([15]));
    expect(Math.max(...gaps("task"))).toBeLessThanOrEqual(20);
    for (let n = 0; n < 4; n++) shipped.add(`N-0/${n}`);
    await round(75); await round(80); await round(85);
    const before = seen.filter(r => r.key.startsWith("N-0/")).length;
    await round(100); await round(105); await round(110);
    expect(seen.filter(r => r.key.startsWith("N-0/"))).toHaveLength(before);
  } finally { for (const u of undo) u(); }
});

it("自动跟上的不挤掉交办里的材料", async () => {
  const id = (await upsertItem(app, undefined, { title: "小林手上的事", spaceId: "team", userId: "lin" }, "user")).id;
  const spaces = await seqMap(Array.from({ length: 11 }), async (_, n) => (await createSpace(app, { id: `lib-${n}`, name: `资料 ${n}`, kind: "project" })).id);
  for (const s of spaces) await addMember(app, s, "lin", "teammate");
  await addLocalMaterials(app, id, spaces.map(ref => ({ kind: "space", ref })), "lin", "user");
  await attachObject(app, id, storyUrl("S-1"), "lin"); await pollObjects(app);
  const brief = await materialsBrief(app, id, "lin", { compact: true });
  expect(spaces.filter(s => !brief.includes(`空间 ${s}`))).toEqual([]);
  expect(brief).toContain("列表页导出");
  expect(brief).not.toContain("接口 D-1");
});
