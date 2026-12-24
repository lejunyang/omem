import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember, updateUser } from "../../../../src/core/users.ts";
import { checkProviderEdit, configureTarget, syncItemProviders, syncTarget, syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { hang } from "../../../../src/context/items/parent.ts";
import { trackingOverview } from "../../../../src/context/items/tracking/overview.ts";
import { assignOwners, unmatchedPeople } from "../../../../src/context/items/tracking/people.ts";
import { saveTracking, trackingOf } from "../../../../src/context/items/tracking/settings.ts";
import { availableProviders, saveSource, teamSources } from "../../../../src/context/items/tracking/sources.ts";
import { teamLineOverview } from "../../../../src/context/items/members/line-overview.ts";
import { lineTimeline } from "../../../../src/context/items/changes/changes.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { assistDue } from "../../../../src/loops/intake/listen-assist.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { attachObject, itemObjects, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { breakTickets, buildUrl, installDemo, RELEASE, reads, releaseUrl, removeDemo, setBuild, setRelease, setStory, signIn, signOut, STORIES, STORY, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App;
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" }, wang = { id: "xiaowang", name: "小王" };
beforeEach(async () => {
  app = testApp();
  await installDemo(app);
  createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  // 空间角色默认不带“看事项”（别人的）和“看工作线”，这个团队的人都给。
  saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: ["space.read", "source.write", "memory.write", "items.view", "work.view"] });
  for (const [id, name, role] of [["lead", "小周", "teammate"], ["lin", "小林", "teammate"], ["wang", "小王", "teammate"]] as const) {
    createUser(app, { id, name, email: id === "lin" ? "Lin@example.com" : null });
    addMember(app, "team", id, role);
  }
  signIn(app, "lead");
});
afterEach(async () => {
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
  closeVault(app.home);
});

const source = (by = "lead", readBy = by) => saveSource(app, "team", by, { provider: STORIES, target: "shop", readBy, enabled: true }).id;
const later = (min: number) => new Date(Date.now() + min * 60_000);
const itemOf = (key: string) => one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=? and home_space='team'", key)!.id;
const notices = (user: string) => all<{ title: string; body: string }>(app.db, "select title, body from notifications where user_id=? order by rowid", user);
const objects = (key: string) => itemObjects(app, itemOf(key), "owner");

describe("外部单子照原样显示", () => {
  // 总览按创建时间倒着排，同一毫秒里导入的两件先后不定：错开，S-2 比 S-1 新。
  const spread = () => ["S-2", "S-1"].forEach((key, i) => run(app.db, "update items set created_at=? where id=?", later(-i - 1).toISOString(), itemOf(key)));
  beforeEach(() => {
    setStory(app, "S-1", { title: "列表页导出", process: "web", assignee: lin, dueAt: "2026-12-30", stages: [{ id: "fe", since: "2026-12-10", owners: [lin] }, { id: "be", since: "2026-12-12", owners: [wang], due: "2026-12-28" }], chats: [{ id: "oc_demo", name: "导出需求群" }], links: [{ kind: "release", key: "R-1", title: "一月第一版" }] });
    setStory(app, "S-2", { title: "客户端改版", process: "client", stages: [{ id: "plan" }] });
  });
  it("两套流程各自原样；一张单同时在两个阶段；导入的事项自动挂上对象", async () => {
    await syncTeamTarget(app, source());
    expect(objects("S-1")).toMatchObject([{ kind: STORY, statusLabel: "还没读到", readAt: null }]);
    await pollObjects(app); spread();
    const view = trackingOverview(app, "team", "lead");
    const [client, web] = view.rows;
    expect(client.objects[0]).toMatchObject({ key: "S-2", own: true, workflow: { id: "client-requirement", label: "客户端需求" }, stages: [{ id: "plan", label: "排期", group: null, column: "排期" }] });
    expect(web.objects[0]).toMatchObject({
      workflow: { label: "网页需求" }, dueAt: "2026-12-30", chats: [{ id: "oc_demo", name: "导出需求群" }], unreadable: null,
      links: [{ kind: RELEASE, kindLabel: "发布单", key: "R-1", title: "一月第一版" }],
      stages: [
        { id: "fe", label: "前端开发", group: "研发", since: "2026-12-10", owners: [{ id: "xiaolin", name: "小林", userId: "lin" }], column: "研发" },
        { id: "be", label: "后端开发", group: "研发", due: "2026-12-28", owners: [{ id: "xiaowang", name: "小王", userId: null }], column: "研发" },
      ],
    });
    expect(web).toMatchObject({ owner: { id: "lin" }, unmatchedOwner: null, columns: ["研发"], unreadable: false, readAt: expect.any(String) });
    // 没配列：有分组按分组，没有就按阶段；没有“其他”。
    expect(view.columns.map(c => c.key).sort()).toEqual(["排期", "研发"].sort());
    expect(view.unassigned).toEqual([]);
    // 一次读一批，用设置的人的登录。
    expect(reads(app).filter(r => Array.isArray(r.what))).toEqual([{ by: "lead", for: "lead", space: "team", what: expect.arrayContaining(["S-1", "S-2"]) }]);
  });
  it("团队分列：按阶段 id 或分组归，id 优先；没归上的给 other 和原名，新出现的阶段单独列出", async () => {
    await syncTeamTarget(app, source()); await pollObjects(app); spread();
    saveTracking(app, "team", "lead", { columns: [{ name: "在做", stages: ["研发"] }, { name: "后端单独看", stages: ["be"] }, { name: "测试", stages: ["测试"] }] });
    const view = trackingOverview(app, "team", "lead");
    expect(view.rows.find(r => r.item.id === itemOf("S-1"))).toMatchObject({ columns: ["在做", "后端单独看"] });
    expect(view.rows.find(r => r.item.id === itemOf("S-2"))).toMatchObject({ columns: ["other"], objects: [{ stages: [{ label: "排期", column: "other" }] }] });
    expect(view.columns.map(c => c.name)).toEqual(["在做", "后端单独看", "测试", "其他"]);
    expect(view.unassigned.map(s => [s.workflow, s.label, s.count])).toEqual([["客户端需求", "排期", 1], ["客户端需求", "双端开发", 0], ["客户端需求", "灰度", 0], ["网页需求", "视觉设计", 0]]);
  });
  it("外部系统里关联的发布单挂上后也用来源写明的登录读，不影响归哪一列；成员自己挂的别的单子不借这份登录", async () => {
    setRelease(app, "R-1", { title: "一月第一版", stages: [{ id: "approve" }] });
    signIn(app, "wang", ["lead"]);
    await syncTeamTarget(app, source("lead", "wang")); await pollObjects(app);
    await attachObject(app, itemOf("S-1"), releaseUrl("R-1"), "lin");
    expect(reads(app).at(-1)).toMatchObject({ by: "wang", for: "lead", what: ["R-1"] });
    const row = trackingOverview(app, "team", "lead").rows.find(r => r.item.id === itemOf("S-1"))!;
    expect(row.objects.map(o => [o.kindLabel, o.own, o.stages[0].label])).toEqual([["需求单", true, "前端开发"], ["发布单", false, "审批"]]);
    expect(row.columns).toEqual(["研发"]);
    setStory(app, "X-1", { title: "别的项目的单子", project: "other" });
    await expect(attachObject(app, itemOf("S-1"), storyUrl("X-1"), "lin")).rejects.toThrow("没有登录示例系统");
    signIn(app, "lin");
    await attachObject(app, itemOf("S-1"), storyUrl("X-1"), "lin");
    expect(reads(app).at(-1)).toMatchObject({ by: "lin", for: "lin", what: ["X-1"] });
  });
  it("看不到这个空间的人读不到总览，别人的个人事项也不出现", async () => {
    createUser(app, { id: "outsider", name: "成员甲" });
    await syncTeamTarget(app, source()); await pollObjects(app);
    expect(trackingOverview(app, "team", "outsider").rows).toEqual([]);
    expect(trackingOverview(app, "team", "wang").rows).toHaveLength(2);
  });
  it("没有“看事项”的人也看得到团队的单子，只有外部系统里的内容：事项说明、改过的标题、手动挂上的对象、绑的群都不给，也不能打开", async () => {
    setRelease(app, "R-1", { title: "一月第一版" }); setBuild(app, "D-1", { title: "不相干的开发单" });
    await syncTeamTarget(app, source()); await pollObjects(app); spread();
    for (const user of ["lead", "lin"]) signIn(app, user);
    await attachObject(app, itemOf("S-1"), releaseUrl("R-1"), "lin");
    await attachObject(app, itemOf("S-1"), buildUrl("D-1"), "lin");
    upsertItem(app, itemOf("S-1"), { title: "小林自己改的标题", detail: "只写给组里看的说明", dueAt: "2026-12-29T10:00:00.000Z" }, "user");
    // 不是团队订阅来的事项，手动挂了一张单子。
    const other = upsertItem(app, undefined, { title: "小林自己的事", spaceId: "team", userId: "lin" }, "user");
    await attachObject(app, other.id, buildUrl("D-1"), "lin");
    createUser(app, { id: "manager", name: "小赵" }); addMember(app, "team", "manager", "manager");
    addMember(app, "team", "wang", "editor");
    for (const user of ["manager", "wang"]) {
      const { rows } = trackingOverview(app, "team", user);
      expect(rows.map(r => [r.item.title, r.item.canOpen, r.owner?.name ?? null])).toEqual([["客户端改版", false, null], ["列表页导出", false, "小林"]]);
      expect(rows[1]).toMatchObject({
        item: { status: null, dueAt: null, parentId: null },
        objects: [{ key: "S-1", link: storyUrl("S-1"), dueAt: "2026-12-30", chats: [], stages: [{ label: "前端开发" }, { label: "后端开发" }], links: [{ key: "R-1", kindLabel: "发布单", status: { label: "发布中", final: false } }] }],
      });
      expect(JSON.stringify(rows)).not.toMatch(/小林自己|只写给组里|不相干|导出需求群/);
    }
    // 事项是自己的，照旧看全；别人的照旧只看单子。
    addMember(app, "team", "lin", "editor");
    const mine = trackingOverview(app, "team", "lin").rows;
    expect(mine.map(r => [r.item.title, r.item.canOpen, r.objects.length])).toEqual([["小林自己的事", true, 1], ["客户端改版", false, 1], ["小林自己改的标题", true, 3]]);
  });
});

describe("谁的登录去读", () => {
  beforeEach(() => setStory(app, "S-1", { title: "列表页导出", stages: [{ id: "fe" }] }));
  it("只能选自己或同意把登录借给设置的人；没登录、没出借、进不来空间的都不行", () => {
    createUser(app, { id: "outsider", name: "成员甲" }); signIn(app, "outsider", "all");
    signIn(app, "lin");
    signIn(app, "wang", ["lead"]);
    expect(() => source("lead", "lin")).toThrow("不能用这个人的登录读");
    expect(() => source("lead", "outsider")).toThrow("不在这个空间");
    expect(availableProviders(app, "team", "lead")).toMatchObject([{ id: STORIES, label: "需求单", targetHint: "项目名，例如 shop", object: STORY, readers: [{ id: "lead" }, { id: "wang", name: "小王" }] }]);
    source("lead", "wang");
    expect(teamSources(app, "team")).toMatchObject([{ target: "shop", readBy: { id: "wang" }, setBy: { id: "lead" }, problem: null }]);
  });
  it("登录断开：马上标读不到，状态和最后读到的时间不变，告诉设置的人一次，不改用别人的；重新登录就恢复", async () => {
    signIn(app, "wang", ["lead"]);
    const id = source("lead", "wang");
    await syncTeamTarget(app, id); await pollObjects(app);
    const [before] = objects("S-1");
    setStory(app, "S-1", { stages: [{ id: "qa" }] });
    signOut(app, "wang");
    await pollObjects(app, later(20)); await pollObjects(app, later(40)); await syncItemProviders(app);
    const [lost] = objects("S-1");
    expect(lost).toMatchObject({ status: "active", unreadable: true, readAt: before.readAt, error: expect.stringContaining("小王的登录失效了") });
    expect(trackingOverview(app, "team", "lead").rows[0]).toMatchObject({ unreadable: true, readAt: before.readAt, objects: [{ stages: [{ id: "fe" }], unreadable: { error: expect.stringContaining("小王") } }] });
    expect(new Set(reads(app).map(r => r.by))).toEqual(new Set(["wang"]));
    expect(notices("lead")).toEqual([{ title: "「项目 A」的需求单读不到了", body: expect.stringContaining("小王的登录失效了") }]);
    expect(teamSources(app, "team")[0].problem).toContain("小王");
    signIn(app, "wang", ["lead"]);
    await pollObjects(app, later(60));
    expect(objects("S-1")[0]).toMatchObject({ unreadable: false, error: null });
    expect(trackingOverview(app, "team", "lead").rows[0].objects[0].stages).toMatchObject([{ id: "qa" }]);
  });
  it.each([["停用", () => updateUser(app, "wang", { disabled: true })], ["离开空间", () => removeMember(app, "team", "wang")], ["收回出借", () => signIn(app, "wang")]] as const)("出借的人%s后也标读不到", async (_what, leave) => {
    signIn(app, "wang", ["lead"]);
    await syncTeamTarget(app, source("lead", "wang")); await pollObjects(app);
    leave();
    await pollObjects(app, later(20));
    expect(objects("S-1")[0].unreadable).toBe(true);
    expect(notices("lead")).toHaveLength(1);
  });
  it("读失败一次不算，连着两次才标读不到，读通了就清掉", async () => {
    await syncTeamTarget(app, source()); await pollObjects(app);
    breakTickets(app, ["S-1"]);
    await pollObjects(app, later(20));
    expect(objects("S-1")[0]).toMatchObject({ unreadable: false, error: expect.stringContaining("读不出来") });
    await pollObjects(app, later(40));
    expect(objects("S-1")[0]).toMatchObject({ unreadable: true, status: "active" });
    expect(notices("lead")).toEqual([]);
    breakTickets(app, []);
    await pollObjects(app, later(80));
    expect(objects("S-1")[0]).toMatchObject({ unreadable: false, error: null });
  });
  it("暂停来源后不再同步也不再读；个人空间不能设团队来源", async () => {
    const id = source();
    await syncTeamTarget(app, id); await pollObjects(app);
    const n = reads(app).length;
    saveSource(app, "team", "lead", { provider: STORIES, target: "shop", readBy: "lead", enabled: false });
    await syncItemProviders(app); await pollObjects(app, later(20));
    expect(reads(app)).toHaveLength(n);
    expect(() => saveSource(app, "personal-lead", "lead", { provider: STORIES, target: "shop", readBy: "lead", enabled: true })).toThrow("团队空间");
  });
});

describe("外部的人对应到成员", () => {
  it("邮箱对得上归他；对不上归设置的人并写明；手动指定以后改归他", async () => {
    setStory(app, "S-1", { title: "甲", assignee: lin, summary: "导出全部订单" }); setStory(app, "S-2", { title: "乙", assignee: wang });
    await syncTeamTarget(app, source());
    expect(getItem(app, itemOf("S-1"))).toMatchObject({ userId: "lin", spaceId: "team", status: "open", detail: `导出全部订单\n\n${storyUrl("S-1")}` });
    expect(getItem(app, itemOf("S-2"))).toMatchObject({ userId: "lead", detail: `负责人：小王（未对应）\n\n${storyUrl("S-2")}` });
    expect(unmatchedPeople(app, "team")).toEqual([{ plugin: "demoflow", id: "xiaowang", name: "小王", email: null, items: 1 }]);
    saveTracking(app, "team", "lead", { people: { demoflow: { xiaowang: "wang" } } }); assignOwners(app, "team");
    expect(getItem(app, itemOf("S-2"))).toMatchObject({ userId: "wang", detail: storyUrl("S-2") });
    expect(unmatchedPeople(app, "team")).toEqual([]);
    // 外部换了负责人，事项跟着换。
    setStory(app, "S-2", { assignee: lin });
    await syncItemProviders(app);
    expect(getItem(app, itemOf("S-2")).userId).toBe("lin");
  });
  it("对不上时归线的主人；对上以后他也上线", async () => {
    setStory(app, "S-1", { title: "甲", assignee: wang });
    await syncTeamTarget(app, source());
    const line = upsertItem(app, undefined, { title: "导出这条线", kind: "line", spaceId: "team", userId: "lin" }, "user");
    addPerson(app, line.id, "lead", {}, "lin");
    hang(app, itemOf("S-1"), line.id);
    await syncItemProviders(app);
    expect(getItem(app, itemOf("S-1"))).toMatchObject({ userId: "lin", parentId: line.id });
    saveTracking(app, "team", "lead", { people: { demoflow: { xiaowang: "wang" } } }); assignOwners(app, "team");
    expect(getItem(app, itemOf("S-1"))).toMatchObject({ userId: "wang", parentId: line.id });
    expect(one(app.db, "select 1 ok from item_people where item_id=? and user_id='wang'", line.id)).toEqual({ ok: 1 });
  });
  it("说明被人改过就不再动它", async () => {
    setStory(app, "S-1", { title: "甲", assignee: wang });
    await syncTeamTarget(app, source());
    upsertItem(app, itemOf("S-1"), { detail: "自己写的说明" }, "user");
    saveTracking(app, "team", "lead", { people: { demoflow: { xiaowang: "wang" } } }); assignOwners(app, "team");
    expect(getItem(app, itemOf("S-1"))).toMatchObject({ userId: "wang", detail: "自己写的说明" });
  });
});

describe("同一张单在一个空间只有一件事项", () => {
  it("两个来源都包括它、两位成员各自订阅过，都只有一件；个人空间里的各自留着", async () => {
    setStory(app, "S-1", { title: "甲", assignee: lin });
    signIn(app, "wang"); signIn(app, "lin");
    const personal = configureTarget(app, "wang", { provider: STORIES, target: "shop", spaceId: "team" });
    await syncTarget(app, "wang", personal.id);
    const own = configureTarget(app, "lin", { provider: STORIES, target: "shop", spaceId: "personal-lin" });
    await syncTarget(app, "lin", own.id);
    const before = all<{ id: string; status: string }>(app.db, "select id, status from items where space_id='team'");
    expect(before).toMatchObject([{ status: "candidate" }]);
    await syncTeamTarget(app, source());
    // 小王先订阅进来的那件由团队接着跟，不再是候选。
    expect(all(app.db, "select id, status, user_id from items where space_id='team'")).toEqual([{ id: before[0].id, status: "open", user_id: "lin" }]);
    setStory(app, "S-1", { title: "甲改名" });
    await syncItemProviders(app);
    expect(all(app.db, "select title from items where space_id='team'")).toEqual([{ title: "甲改名" }]);
    expect(all(app.db, "select title from items where space_id='personal-lin'")).toEqual([{ title: "甲改名" }]);
  });
});

describe("状态变了以后", () => {
  it("阶段、负责人、截止变化写进事项和线的时间线，算进展；只是读到同样的样子不写", async () => {
    setStory(app, "S-1", { title: "甲", assignee: lin, dueAt: "2026-12-30", stages: [{ id: "fe", owners: [lin] }] });
    await syncTeamTarget(app, source()); await pollObjects(app);
    const line = upsertItem(app, undefined, { title: "导出这条线", kind: "line", spaceId: "team", userId: "lead" }, "user");
    addPerson(app, line.id, "lin", {}, "lead");
    hang(app, itemOf("S-1"), line.id);
    run(app.db, "update item_events set at='2026-01-01T00:00:00.000Z' where item_id=?", itemOf("S-1"));
    await pollObjects(app, later(20));
    expect(lineTimeline(app, line.id)).toEqual([]);
    setStory(app, "S-1", { dueAt: "2027-01-05", stages: [{ id: "be", owners: [wang] }, { id: "qa", owners: [wang] }] });
    await pollObjects(app, later(40));
    const said = "需求单《甲》：阶段：前端开发 → 后端开发、提测；负责人：小林 → 小王；截止：2026-12-30 → 2027-01-05";
    expect(lineTimeline(app, line.id)).toMatchObject([{ origin: "object", type: "stage", summary: said, itemId: itemOf("S-1") }]);
    expect(itemEvents(app, itemOf("S-1")).at(-1)).toMatchObject({ actor: "external", text: `${said} ${storyUrl("S-1")}` });
    const detail = teamLineOverview(app, line.id, "lead", Date.now(), 5).items.find(i => i.id === itemOf("S-1"))!;
    expect(detail.stalledDays).toBe(0);
  });
  it("单子动了就重看这条线：没动时不看", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "fe" }] });
    await syncTeamTarget(app, source()); await pollObjects(app);
    const line = upsertItem(app, undefined, { title: "导出这条线", kind: "line", spaceId: "team", userId: "owner" }, "user");
    addPerson(app, line.id, "lead", {}, "owner");
    hang(app, itemOf("S-1"), line.id);
    const watch = setItemListening(app, line.id, true, { reply: "none" })!;
    const last = new Date(Date.now() - 30 * 3600_000).toISOString();
    run(app.db, "insert into kv(key,value) values(?,?)", `listen_assist:${watch.id}`, last);
    // 上次看的时候这些都已经在了。
    run(app.db, "update items set updated_at='2026-01-01T00:00:00.000Z'"); run(app.db, "update item_events set at='2026-01-01T00:00:00.000Z'"); run(app.db, "delete from item_changes");
    expect(await assistDue(app)).toEqual([]);
    setStory(app, "S-1", { stages: [{ id: "qa" }] });
    await pollObjects(app, later(20));
    expect(await assistDue(app)).toHaveLength(1);
  });
  it("外部结束了事项跟着结束，对象再读一次拿到最后的样子，之后不读", async () => {
    setStory(app, "S-1", { title: "甲", stages: [{ id: "qa" }] });
    await syncTeamTarget(app, source()); await pollObjects(app);
    await new Promise(r => setTimeout(r, 5));
    setStory(app, "S-1", { status: "online", stages: [] });
    await syncItemProviders(app);
    expect(getItem(app, itemOf("S-1")).status).toBe("done");
    await pollObjects(app, later(20));
    expect(objects("S-1")[0]).toMatchObject({ statusLabel: "已上线", final: true });
    const n = reads(app).length;
    await pollObjects(app, later(60));
    expect(reads(app)).toHaveLength(n);
    expect(trackingOverview(app, "team", "lead").rows).toMatchObject([{ item: { status: "done" }, columns: ["已上线"] }]);
  });
  it("团队的事项不回写：成员在 omem 里关掉它不会去改外部，也不挡他改自己的事项", async () => {
    setStory(app, "S-1", { title: "甲", assignee: lin });
    await syncTeamTarget(app, source());
    expect(() => checkProviderEdit(app, "lin", itemOf("S-1"))).not.toThrow();
    upsertItem(app, itemOf("S-1"), { status: "done" }, "user");
    expect(all(app.db, "select * from item_provider_writes")).toEqual([]);
    expect(all(app.db, "select * from asks")).toEqual([]);
  });
});

it("设置的改动记审计，留着前后差异；同一个阶段不能放两列", () => {
  saveTracking(app, "team", "lead", { columns: [{ name: "在做", stages: ["fe"] }] });
  saveTracking(app, "team", "lead", { columns: [{ name: "开发", stages: ["fe", "be"] }] });
  source();
  const rows = all<{ actor: string; action: string; target: string; detail: string }>(app.db, "select actor,action,target,detail from audit_events where action like 'tracking.%' order by id");
  expect(rows.map(r => [r.actor, r.action, r.target])).toEqual([["lead", "tracking.settings", "team"], ["lead", "tracking.settings", "team"], ["lead", "tracking.source", "team"]]);
  expect(JSON.parse(rows[1].detail)).toEqual({ before: { columns: [{ name: "在做", stages: ["fe"] }] }, after: { columns: [{ name: "开发", stages: ["fe", "be"] }] } });
  expect(JSON.parse(rows[2].detail)).toMatchObject({ before: null, after: { provider: STORIES, target: "shop", readBy: "lead", enabled: true } });
  expect(() => saveTracking(app, "team", "lead", { columns: [{ name: "甲", stages: ["fe"] }, { name: "乙", stages: ["fe"] }] })).toThrow("只能归一列");
  expect(trackingOf(app, "team").columns).toEqual([{ name: "开发", stages: ["fe", "be"] }]);
  expect(getSpace(app, "team").settings.tracking).toMatchObject({ people: {} });
});
