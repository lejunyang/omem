import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { teamLineOverview } from "../../../../src/context/items/members/line-overview.ts";
import { addPerson, setSteward } from "../../../../src/context/items/members/people.ts";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { itemEvents, upsertItem, type Item } from "../../../../src/context/items/store.ts";
import { addLink, removeLink } from "../../../../src/context/items/tracking/plan/links.ts";
import { planRound } from "../../../../src/context/items/tracking/plan/milestones.ts";
import { findLink, waitsOf } from "../../../../src/context/items/tracking/plan/store.ts";
import { linePlan, milestoneLines, type LinePlan } from "../../../../src/context/items/tracking/plan/view.ts";
import { addPost } from "../../../../src/context/items/tracking/push/posts.ts";
import { sendPost } from "../../../../src/context/items/tracking/push/send.ts";
import { pushRound } from "../../../../src/context/items/tracking/push/round.ts";
import { wantedIn } from "../../../../src/context/items/tracking/push/nudge.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { spaceFacts } from "../../../../src/context/items/tracking/signals/facts.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { hang } from "../../../../src/context/items/parent.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { listAsks } from "../../../../src/kernel/asks/asks.ts";
import type { ChatAddress, SentRef } from "../../../../src/kernel/channels/contract.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { lineStateTask } from "../../../../src/loops/intake/listen-assist.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES, type Ticket } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** 大需求的先后和里程碑（docs/v2/loops/team-tracking.md 第 4 节）。十二月 21 日是周一，19、20 日是周末。 */
let app: App, line: Item, undo = () => {};
const at = (day: number, hour = 10, minute = 5) => vi.setSystemTime(Date.UTC(2026, 11, day, hour - 8, minute));
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" }, wang = { id: "xiaowang", name: "小王", email: "wang@example.com" };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); at(14, 9);
  app = await testApp(); app.config.timezone = "Asia/Shanghai"; app.config.notify.quietStart = 23; app.config.notify.quietEnd = 8;
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  const read = ["space.read", "source.write", "memory.write", "items.view", "work.view"];
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: read });
  await saveRole(app, { id: "outside", name: "旁听", scope: "space", permissions: ["space.read", "work.view"] });
  for (const [id, name, role] of [["lead", "小周", "teammate"], ["lin", "小林", "teammate"], ["wang", "小王", "teammate"], ["guest", "小陈", "outside"]] as const) {
    await createUser(app, { id, name, email: id === "lead" || id === "guest" ? null : `${id}@example.com` });
    await addMember(app, "team", id, role);
  }
  await signIn(app, "owner");
  line = await upsertItem(app, undefined, { kind: "line", spaceId: "team", userId: "lead", title: "退款改造" }, "user");
  for (const p of ["lin", "wang", "guest"]) await addPerson(app, line.id, p, {}, "lead");
});
afterEach(async () => {
  undo(); undo = () => {}; removeDemo(); vi.useRealTimers();
  await new Promise<void>(r => setImmediate(r));
  app.db.close(); closeVault(app.home);
});

const due = (day: number) => new Date(Date.UTC(2026, 11, day, 15, 59)).toISOString();
/** 时间是停着的：排先后看创建时间，每建一样往后走一秒。 */
const tick = () => vi.setSystemTime(Date.now() + 1000);
/** 线下面的一件。 */
const piece = async (title: string, userId: string, day: number | null) => {
  tick();
  const i = await upsertItem(app, undefined, { spaceId: "team", userId, title, dueAt: day ? due(day) : null }, "user");
  await hang(app, i.id, line.id);
  return i;
};
const wait = async (a: Item, b: Item) => tick() && await addLink(app, a.id, b.id, { origin: "manual", by: "lead" });
const close = (i: Item, status: "done" | "cancelled" = "done") => upsertItem(app, i.id, { status }, "user");
const plan = (who = "lead") => linePlan(app, line, who);
const server = async () => {
  const s = await startServer(app, { port: 0, quiet: true });
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, who: string, payload?: object) => { const r = await s.inject({ method, url: `/api/tracking/-${url}`, headers: { authorization: `Bearer ${await createApiToken(app, who)}` }, payload }); return { status: r.statusCode, body: r.json() as LinePlan & { error?: string; message?: string } }; };
  return { call, end: () => s.close() };
};
const texts = async (i: Item) => (await itemEvents(app, i.id)).map(e => e.text);

describe("先后关系", () => {
  it("绕成一圈的、等自己的、别的空间里的都连不上；连上和去掉都写在时间线上", async () => {
    const [api, web, test] = [await piece("接口", "lin", 16), await piece("前端", "wang", 18), await piece("联调", "wang", 21)];
    await wait(web, api); await wait(test, web);
    await expect(() => wait(api, test)).rejects.toThrow("「联调」自己也在等「接口」，连上就绕成一圈了");
    await expect(() => wait(api, api)).rejects.toThrow("不能等它自己");
    await createSpace(app, { id: "other", name: "项目 B", kind: "project" });
    const far = await upsertItem(app, undefined, { spaceId: "other", userId: "lead", title: "别处的事" }, "user");
    await expect(() => wait(api, far)).rejects.toThrow("同一条线上，或者同一个空间里");
    expect(await texts(web)).toContain("要等「接口」先做完");
    await removeLink(app, web.id, api.id, "lead");
    expect(await texts(web)).toContain("不用等「接口」了");
    await wait(api, test);
    expect((await waitsOf(app, [api.id, web.id, test.id])).map(l => [l.itemId, l.waitsFor])).toEqual([[test.id, web.id], [api.id, test.id]]);
  });

  it("上游做完了，下游的时间线写一条；还在等别的也写明，取消的说不用再等", async () => {
    const [api, doc, web] = [await piece("接口", "lin", 16), await piece("文案", "wang", 16), await piece("前端", "wang", 18)];
    await wait(web, api); await wait(web, doc);
    await close(api);
    expect(await texts(web)).toContain("「接口」做完了，还在等「文案」");
    await close(doc, "cancelled");
    expect(await texts(web)).toContain("「文案」取消了，不用再等它，可以开始了");
  });

  it("近况、看现状和提醒的事实里都带上在等哪一件、等了几个工作日", async () => {
    const api = await piece("接口", "lin", 16), web = await piece("前端", "wang", 18);
    await wait(web, api); at(17);
    const v = await teamLineOverview(app, line.id, "lead");
    expect(v.items.find(i => i.id === web.id)!.waitsFor).toEqual([{ id: api.id, title: "接口", days: 3 }]);
    expect(v.people.find(p => p.userId === "wang")!.waiting).toBe(1);
    expect(v.waits).toEqual([{ from: "wang", to: "lin", itemIds: [web.id] }]);
    expect(await lineStateTask(app, null, line, "suggest")).toContain(`先等 ${api.id}「接口」（3 个工作日了）`);
    setStory(app, "S-1", { title: "前端", assignee: wang }); await source();
    const story = await itemOf("S-1");
    await addLink(app, story, api.id, { origin: "manual", by: "lead" }); at(18);
    const f = (await spaceFacts(app, "team", new Date()))[0];
    expect(f.values.waiting).toBe(true);
    expect(f.kept.waitsFor).toMatchObject([{ title: "接口", days: 1 }]);
  });

  it("外部单子上写着的先后照着连，那边去掉了也去掉；人去掉的不接回来", async () => {
    setStory(app, "S-1", { title: "接口", assignee: lin }); setStory(app, "S-2", { title: "前端", assignee: wang, links: [{ kind: "story", key: "S-1", waits: true }] });
    await source(); await round();
    const [api, web] = [await itemOf("S-1"), await itemOf("S-2")];
    expect(await findLink(app, web, api)).toMatchObject({ origin: "ticket", addedBy: null, removed: false });
    setStory(app, "S-2", { links: [] }); await round();
    expect((await findLink(app, web, api))!.removed).toBe(true);
    setStory(app, "S-2", { links: [{ kind: "story", key: "S-1", waits: true }] }); await round();
    expect((await findLink(app, web, api))!.removed).toBe(false);
    await removeLink(app, web, api, "lead"); await round();
    expect((await findLink(app, web, api))!.removed).toBe(true);
  });
});

const source = async () => { await syncTeamTarget(app, (await saveSource(app, "team", "owner", { provider: STORIES, target: "shop", readBy: "owner", enabled: true })).id); await pollObjects(app, new Date()); };
const sync = async () => { await syncTeamTarget(app, (await one<{ id: string }>(app.db, "select id from item_provider_targets"))!.id); };
/** 过一刻钟，再读一次单子、算一轮。 */
const round = async () => { vi.setSystemTime(Date.now() + 16 * 60_000); await sync(); await pollObjects(app, new Date()); await planRound(app); };
const itemOf = async (key: string) => (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key=? and home_space='team'", key))!.id;

describe("里程碑", () => {
  const stone = async (body: object) => { const { call, end } = await server(); const r = await call("POST", `/lines/${line.id}/milestones`, "lead", body); await end(); return r; };
  const all_ = (...items: Item[]) => [{ who: { items: items.map(i => i.id) }, when: null }];

  it("条件满足的那一轮记下达成，写进线的时间线；又差了就空回去", async () => {
    const api = await piece("接口", "lin", 16), web = await piece("前端", "wang", 18);
    const r = await stone({ name: "提测", due: "2026-12-18", needs: all_(api, web) });
    expect(r.body.milestones).toMatchObject([{ name: "提测", met: 0, total: 2, reachedAt: null, needs: [{ text: "「接口」「前端」都要做完" }] }]);
    await close(api); await planRound(app);
    expect((await plan()).milestones[0]).toMatchObject({ met: 1, reachedAt: null });
    await close(web); at(18); await planRound(app);
    expect((await plan()).milestones[0]).toMatchObject({ met: 2, reachedAt: new Date().toISOString(), plan: null });
    const said = async () => (await all<{ summary: string }>(app.db, "select summary from item_changes where item_id=? and summary like '里程碑%' order by at,rowid", line.id)).map(c => c.summary);
    expect(await said()).toEqual(["里程碑「提测」达成了"]);
    await planRound(app);
    expect(await said()).toHaveLength(1);
    await upsertItem(app, web.id, { status: "open" }, "user"); await planRound(app);
    expect((await plan()).milestones[0].reachedAt).toBeNull();
    expect(await said()).toEqual(["里程碑「提测」达成了", "里程碑「提测」又没到齐：还差 1 件"]);
  });

  it("条件写列、写阶段、写级别都和提醒标准同一套，做完的都算到了", async () => {
    const stages = (id: string): Partial<Ticket> => ({ stages: [{ id, since: "2026-12-10" }] });
    setStory(app, "S-1", { title: "接口", assignee: lin, ...stages("be") }); setStory(app, "S-2", { title: "前端", assignee: wang, ...stages("qa") });
    await source();
    const [api, web] = [await itemOf("S-1"), await itemOf("S-2")];
    for (const id of [api, web]) await hang(app, id, null);
    const { setParent } = await import("../../../../src/context/items/parent.ts");
    for (const id of [api, web]) await setParent(app, id, line.id);
    const column = { all: [{ field: "column", op: "in", value: ["测试"] }] };
    const r = await stone({ name: "提测", due: null, needs: [{ who: { items: [api, web] }, when: column }] });
    expect(r.body.milestones[0]).toMatchObject({ met: 1, total: 2, needs: [{ text: "「接口」「前端」都要在“测试”列", left: [{ id: api, title: "接口" }] }] });
    setStory(app, "S-1", { status: "online", stages: [] }); await round();
    expect((await plan()).milestones[0].reachedAt).toBeTruthy();
    expect((await stone({ name: "上线", due: null, needs: [{ who: { tier: "nope" }, when: null }] })).status).toBe(400);
  });

  it("上游拖晚三天，里程碑的预计跟着晚，写明晚在哪一件；没有日期的不猜", async () => {
    const api = await piece("接口", "lin", 16), web = await piece("前端", "wang", 18), test = await piece("联调", "wang", null);
    await wait(web, api); await wait(test, web);
    const r = await stone({ name: "提测", due: "2026-12-18", needs: all_(web) });
    expect(r.body.milestones[0].plan).toEqual({ day: "2026-12-18", late: 0, on: null, undated: [] });
    await planRound(app);
    // 上游从周三改到周一：晚三个工作日，前端原来排在它两个工作日之后。
    await upsertItem(app, api.id, { dueAt: due(21) }, "user"); await planRound(app);
    expect((await plan()).milestones[0].plan).toEqual({ day: "2026-12-23", late: 3, on: { id: api.id, title: "接口", canOpen: true }, undated: [] });
    expect(await milestoneLines(app, line, new Date())).toEqual(["「提测」2026-12-18：「前端」要做完，到了 0 / 1 件，按现在的计划 2026-12-23 能到，晚 3 个工作日，晚在「接口」"]);
    // 前端自己重新排了日期：按新的算。
    await upsertItem(app, web.id, { dueAt: due(22) }, "user"); await planRound(app);
    expect((await plan()).milestones[0].plan).toMatchObject({ day: "2026-12-22", late: 2, on: { id: web.id } });
    // 过了计划日期还没完的，最早是今天。
    at(24); expect((await plan()).milestones[0].plan).toMatchObject({ day: "2026-12-25", on: { id: api.id } });
    const more = await stone({ name: "上线", due: "2026-12-31", needs: all_(web, test) });
    expect(more.body.milestones[1].plan).toMatchObject({ day: "2026-12-25", undated: [{ title: "联调" }] });
    // 自己没有日期的，等的那件哪天好也说明不了它哪天好。
    const only = await stone({ name: "回归", due: null, needs: all_(test) });
    expect(only.body.milestones.find(m => m.name === "回归")!.plan).toEqual({ day: null, late: null, on: null, undated: [{ id: test.id, title: "联调", canOpen: true }] });
  });

  it("只要到某一列的，看现在这一段计划哪天过，不拿截止那天当", async () => {
    setStory(app, "S-1", { title: "接口", assignee: lin, dueAt: "2026-12-30", stages: [{ id: "be", since: "2026-12-10", due: "2026-12-17" }] });
    await source();
    const { setParent } = await import("../../../../src/context/items/parent.ts"); await setParent(app, await itemOf("S-1"), line.id);
    const r = await stone({ name: "提测", due: "2026-12-18", needs: [{ who: { items: [await itemOf("S-1")] }, when: { all: [{ field: "column", op: "in", value: ["测试"] }] } }] });
    expect(r.body.milestones[0].plan).toEqual({ day: "2026-12-17", late: 0, on: null, undated: [] });
  });
});

describe("推送和推进", () => {
  const sent: string[] = [];
  const connect = () => {
    sent.length = 0;
    undo = registerChannel(app, {
      id: "lark", provider: "lark", label: "飞书", maxLength: 18000, caps: { edit: true }, notice: false,
      send: async (to: ChatAddress, text: string): Promise<SentRef> => { sent.push(text); return { channel: "lark", chatId: to.chatId, messageId: `om_${sent.length}` }; },
      direct: userId => ({ channel: "lark", chatId: `ou_${userId}`, kind: "p2p" }), groupMention: async () => text => text,
      groups: async () => [{ id: "oc_team", name: "产研群" }], chat: async () => ({ name: "需求群", kind: "group" }),
    });
  };
  it("里程碑达成走重要变化，先给人看；攒着的时候又没到齐就不说", async () => {
    connect(); at(14, 10);
    await saveTracking(app, "team", "owner", { report: { chatId: "oc_team" }, push: { change: { on: true } } });
    const api = await piece("接口", "lin", 16), { call, end } = await server();
    for (const name of ["提测", "上线"]) await call("POST", `/lines/${line.id}/milestones`, "lead", { name, due: null, needs: [{ who: { items: [api.id] }, when: null }] });
    await end();
    await close(api); await planRound(app); await pushRound(app);
    at(14, 10, 40); await pushRound(app);
    const [card] = (await listAsks(app, { status: "pending" })).filter(a => a.handler === "tracking-posts");
    expect((card.ui!.fields![1] as { default: string }).default).toMatch(/^\[?《退款改造》.*：里程碑「(提测|上线)」达成了，里程碑「(提测|上线)」达成了$/);
    // 又打开、又做完：同一个 30 天里不再说。
    await upsertItem(app, api.id, { status: "open" }, "user"); await planRound(app); await close(api); await planRound(app);
    at(14, 12); await pushRound(app);
    expect((await one<{ n: number }>(app.db, "select count(*) n from team_posts"))!.n).toBe(1);
  });
  it("要等的都做完了，在群里告诉下游的负责人可以开始了；还在等别的、他已经动了的不说", async () => {
    connect();
    setStory(app, "S-1", { title: "接口", assignee: lin }); setStory(app, "S-2", { title: "文案", assignee: lin }); setStory(app, "S-3", { title: "前端", assignee: wang, chats: [{ id: "oc_need", name: "需求群" }] });
    await source(); await saveTracking(app, "team", "owner", { push: { nudge: { on: true } } });
    const [api, doc, web] = await seqMap(["S-1", "S-2", "S-3"], itemOf);
    for (const up of [api, doc]) tick() && await addLink(app, web, up, { origin: "manual", by: null });
    at(15); setStory(app, "S-1", { status: "online", stages: [] }); await round();
    expect((await wantedIn(app, "team", new Date())).due).toEqual([]);
    at(16); setStory(app, "S-2", { status: "online", stages: [] }); await round();
    expect((await wantedIn(app, "team", new Date())).due).toMatchObject([{ itemId: web, userId: "wang", chats: ["oc_need"], question: "《接口》《文案》做完了，《前端》可以开始了，今天能接上吗？" }]);
    // 拟好以后上游才设成“仅私下”：那句话里有它的名字，不发。
    const said = (await wantedIn(app, "team", new Date())).due[0];
    await addPost(app, { id: "p1", spaceId: "team", kind: "nudge", chatId: "oc_need", day: "2026-12-16", why: "他要等的刚做完", text: said.question, items: [{ itemId: web, userId: "wang", text: said.question, key: said.key }] });
    await run(app.db, "update items set visibility='private' where id=?", api);
    expect(await sendPost(app, "p1", "owner", new Date())).toBe("没发：里面有一件改成了仅私下"); expect(sent).toEqual([]);
    await recordChange(app, { itemId: web, type: "info", summary: "开始写了", origin: "member" });
    at(17); expect((await wantedIn(app, "team", new Date())).due).toEqual([]);
  });
});

describe("谁能改、谁看得到", () => {
  it("线的主人和代理能改；成员只能写自己那件在等谁，去掉也只能去掉自己写的", async () => {
    const api = await piece("接口", "lin", 16), web = await piece("前端", "wang", 18), test = await piece("联调", "wang", 21);
    await setSteward(app, line.id, "lin", true, "lead");
    const { call, end } = await server(), needs = [{ who: { items: [api.id] }, when: null }], waits = `/lines/${line.id}/waits`;
    expect((await call("POST", `/lines/${line.id}/milestones`, "wang", { name: "提测", due: null, needs })).status).toBe(403);
    const made = await call("POST", `/lines/${line.id}/milestones`, "lin", { name: "提测", due: null, needs });
    expect(made.status).toBe(200);
    expect((await call("POST", waits, "wang", { item: api.id, waitsFor: web.id })).status).toBe(403);
    expect((await call("POST", waits, "wang", { item: web.id, waitsFor: api.id })).status).toBe(200);
    expect((await call("POST", waits, "lead", { item: test.id, waitsFor: web.id })).status).toBe(200);
    const mine = (await call("GET", `/lines/${line.id}/plan`, "wang")).body;
    expect(mine.can.edit).toBe(false); expect(mine.breakdown).toBeUndefined();
    expect(mine.rows.map(r => [r.title, r.mine, r.waits.map(w => [w.title, w.removable])])).toEqual([["接口", false, []], ["前端", true, [["接口", true]]], ["联调", true, [["前端", false]]]]);
    expect(mine.blocking.map(b => [b.title, b.waits.map(w => w.title)])).toEqual([["接口", ["前端"]], ["前端", ["联调"]]]);
    expect((await call("DELETE", `${waits}/${test.id}/${web.id}`, "wang")).status).toBe(403);
    expect((await call("DELETE", `${waits}/${web.id}/${api.id}`, "wang")).status).toBe(200);
    expect((await call("DELETE", `/lines/${line.id}/milestones/${made.body.milestones[0].id}`, "lin")).body.milestones).toEqual([]);
    await end();
  });
  it("看不到的事项只给外部单子的标题，没有单子的连标题也不给，只算有几件", async () => {
    setStory(app, "S-1", { title: "外部的接口", assignee: lin }); await source();
    const { setParent } = await import("../../../../src/context/items/parent.ts"), api = await itemOf("S-1");
    await setParent(app, api, line.id); await upsertItem(app, api, { title: "omem 里改过的标题" }, "user");
    const web = await piece("前端", "wang", 18); await addLink(app, web.id, api, { origin: "manual", by: "lead" });
    const p = await plan("guest");
    expect(p.rows.map(r => [r.title, r.canOpen, r.ticket?.key])).toEqual([["外部的接口", false, "S-1"]]);
    expect(p.hidden).toBe(1); expect(JSON.stringify(p)).not.toContain("omem 里改过的标题"); expect(JSON.stringify(p)).not.toContain("前端");
  });
});
