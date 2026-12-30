import { seqMap } from "../../../../src/core/seq.ts";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, setKv } from "../../../../src/core/db.ts";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { can, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { createHookSecret } from "../../../../src/kernel/modules/plugins/hooks/hooks.ts";
import { addItemEvent, upsertItem } from "../../../../src/context/items/store.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { trackingOverview } from "../../../../src/context/items/tracking/overview.ts";
import { syncItemProviders } from "../../../../src/context/items/providers.ts";
import { addPost, setPost } from "../../../../src/context/items/tracking/push/posts.ts";
import { signalRound } from "../../../../src/context/items/tracking/signals/round.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { installDemo, reads, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App, server: FastifyInstance;
beforeEach(async () => {
  app = await testApp();
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createUser(app, { id: "lead", name: "小周" }); await addMember(app, "team", "lead", "manager");
  await createUser(app, { id: "lin", name: "小林", email: "lin@example.com" }); await addMember(app, "team", "lin", "editor");
  await createUser(app, { id: "outsider", name: "成员甲" });
  server = await startServer(app, { port: 0, quiet: true });
});
afterEach(async () => {
  await server.close();
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
  closeVault(app.home);
});
const as = async (user: string) => ({ authorization: `Bearer ${await createApiToken(app, user, "test")}` });
const call = async (user: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) => server.inject({ method, url: `/api/tracking/team${url}`, headers: await as(user), ...(payload ? { payload } : {}) });

it("空间管理者设来源、分列和人的对应；编辑和空间外的人改不了、看不到设置", async () => {
  await signIn(app, "lead");
  setStory(app, "S-1", { title: "列表页导出", assignee: { id: "xiaolin", name: "小林" }, stages: [{ id: "fe" }] });
  const source = { provider: STORIES, target: "shop", readBy: "lead" };
  for (const user of ["lin", "outsider"]) {
    expect((await call(user, "GET", "")).statusCode).toBe(403);
    expect((await call(user, "PUT", "", { columns: [] })).statusCode).toBe(403);
    expect((await call(user, "PUT", "/sources", source)).statusCode).toBe(403);
  }
  const { id } = (await call("lead", "PUT", "/sources", source)).json();
  expect((await call("lin", "POST", `/sources/${id}/pull`)).statusCode).toBe(403);
  expect((await call("lead", "POST", `/sources/${id}/pull`)).json()).toEqual({ ok: true });
  expect((await call("lead", "PUT", "/sources", { ...source, readBy: "lin" })).statusCode).toBe(400);

  const settings = (await call("lead", "GET", "")).json();
  expect(settings).toMatchObject({
    columns: [], people: {}, sources: [{ id, label: "需求单", target: "shop", enabled: true, items: 1, problem: null }],
    providers: [{ id: STORIES, readers: [{ id: "lead", name: "小周" }] }], unmatched: [{ plugin: "demoflow", id: "xiaolin", items: 1 }],
  });
  const saved = await call("lead", "PUT", "", { people: { demoflow: { xiaolin: "lin" } }, columns: [{ name: "在做", stages: ["研发"] }] });
  expect(saved.json()).toMatchObject({ people: { demoflow: { xiaolin: "lin" } }, unmatched: [] });
  expect(await one(app.db, "select user_id from items where space_id='team'")).toEqual({ user_id: "lin" });
  expect((await call("lead", "PUT", "", { columns: [{ name: "other", stages: [] }] })).statusCode).toBe(400);
  // 本人在空间页保存别的设置，不会把这一块带回旧的。
  await server.inject({ method: "PATCH", url: "/api/spaces/team", payload: { settings: { tracking: { columns: [], people: {} }, autoLint: false } } });
  expect((await getSpace(app, "team")).settings).toMatchObject({ autoLint: false, tracking: { columns: [{ name: "在做" }] } });
});

it("总览：空间管理者和普通成员都看得到全部团队单子，打不开的标明；空间外的人 403", async () => {
  await signIn(app, "lead");
  expect((await call("lin", "GET", "/overview")).json()).toMatchObject({ rows: [], hasSources: false });
  setStory(app, "S-1", { title: "甲", assignee: { id: "xiaolin", email: "lin@example.com" } }); setStory(app, "S-2", { title: "乙" });
  const { id } = (await call("lead", "PUT", "/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `/sources/${id}/pull`);
  expect((await call("outsider", "GET", "/overview")).statusCode).toBe(403);
  const seen = async (user: string) => (await call(user, "GET", "/overview")).json().rows.map((r: { item: { title: string; canOpen: boolean } }) => [r.item.title, r.item.canOpen]).sort();
  expect(await seen("lin")).toEqual([["乙", false], ["甲", true]]);
  expect(await seen("lead")).toEqual([["乙", true], ["甲", false]]);
  const whole = (await server.inject("/api/tracking/team/overview")).json();
  expect(whole.hasSources).toBe(true);
  expect(whole.rows).toHaveLength(2);
  const imported = whole.rows.find((r: { item: { title: string } }) => r.item.title === "甲");
  await addItemEvent(app, imported.item.id, "request", "受理", "lin");
  const mixed = (await call("lin", "GET", "/overview")).json().rows;
  expect(mixed).toHaveLength(2);
  expect(mixed.find((r: { item: { id: string } }) => r.item.id === imported.item.id).request).toBeTruthy();
  expect(JSON.stringify((await call("lead", "GET", "/overview")).json().rows)).not.toContain("acceptedAt");
  // 别的页面的入口：设了来源、他又进得去的空间。
  const tracked = async (user: string) => (await server.inject({ url: "/api/tracking/-/spaces", headers: await as(user) })).json();
  expect(await tracked("lin")).toEqual([{ id: "team", name: "项目 A" }]);
  expect(await tracked("outsider")).toEqual([]);
});

it("tracking.manage 默认给空间管理者，自定义角色里也能勾", async () => {
  await saveRole(app, { id: "pm", name: "项目经理", scope: "space", permissions: ["space.read", "tracking.manage"] });
  await addMember(app, "team", "outsider", "pm");
  expect(await seqMap(["lead", "lin", "outsider", "owner"], u => can(app, u, "tracking.manage", "team"))).toEqual([true, false, true, true]);
});

it("回调带来还没跟的单子：在订阅范围里的进来并马上读到，不在的不收", async () => {
  await signIn(app, "lead");
  await call("lead", "PUT", "/sources", { provider: STORIES, target: "shop", readBy: "lead" });
  setStory(app, "S-9", { title: "新单子", stages: [{ id: "ui" }] });
  setStory(app, "X-1", { title: "别的项目", project: "other" });
  const secret = await createHookSecret(app, "demoflow", "changed");
  const told = (key: string) => server.inject({ method: "POST", url: `/api/hooks/demoflow/changed/${secret}`, payload: { kind: "story", key } });
  expect((await told("S-9")).statusCode).toBe(200);
  expect((await told("X-1")).statusCode).toBe(200);
  expect(await all(app.db, "select i.title, o.status from items i join item_materials m on m.item_id=i.id join flow_objects o on o.id=m.ref")).toEqual([{ title: "新单子", status: "active" }]);
  expect(reads(app).filter(r => Array.isArray(r.what)).map(r => r.what)).toEqual([["S-9"]]);
});

/** 飞书渠道的替身：机器人在 `groups` 这几个群里。 */
function fakeLark(groups: { id: string; name: string }[]) {
  const undo = registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, send: async () => null, direct: () => null, groups: async () => groups });
  undos.push(undo);
}
const undos: (() => void)[] = [];
afterEach(() => { for (const undo of undos.splice(0)) undo(); });

it("推送到哪个群：主人能选机器人在的全部群；管理者只能选自己也在的和归到这个空间的，别的群看不到名字也存不进去", async () => {
  expect((await call("lead", "GET", "/chats")).json()).toBeNull();
  const groups = [{ id: "oc_mine", name: "项目 A 开发群" }, { id: "oc_space", name: "项目 A 需求群" }, { id: "oc_other", name: "别组的群" }];
  fakeLark(groups);
  await linkIdentity(app, "lead", "lark", "ou_lead");
  await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values('oc_mine','lead',?)", now());
  await setChatSettings(app, "lark", "oc_space", { spaceId: "team" });
  expect((await call("lin", "GET", "/chats")).statusCode).toBe(403);
  const options = async (user: string) => (await call(user, "GET", "/chats")).json();
  expect((await options("lead")).choices.map((c: { id: string }) => c.id).sort()).toEqual(["oc_mine", "oc_space"]);
  expect((await call("lead", "PUT", "", { report: { chatId: "oc_other" } })).statusCode).toBe(403);
  expect((await call("lead", "PUT", "", { report: { chatId: "oc_mine" } })).json().report).toEqual({ chatId: "oc_mine" });
  expect((await options("lead")).current).toEqual({ id: "oc_mine", state: "ok" });

  const owner = (method: "GET" | "PUT", url: string, payload?: object) => server.inject({ method, url: `/api/tracking/team${url}`, ...(payload ? { payload } : {}) });
  expect((await owner("GET", "/chats")).json().choices).toHaveLength(3);
  expect((await owner("PUT", "", { report: { chatId: "oc_other" } })).statusCode).toBe(200);
  expect((await options("lead")).current).toEqual({ id: "oc_other", state: "hidden" });
  expect((await call("lead", "GET", "/chats")).body).not.toContain("别组的群");
  // 机器人后来被移出。
  groups.splice(2, 1);
  expect((await options("lead")).current).toEqual({ id: "oc_other", state: "gone" });
});

it("最近的修改带前后的样子；没再改过的能撤回，写回去设置就回到之前", async () => {
  await signIn(app, "lead");
  const source = { provider: STORIES, target: "shop", readBy: "lead" };
  await call("lead", "PUT", "/sources", source);
  await call("lead", "PUT", "", { columns: [{ name: "在做", stages: ["fe"] }] });
  await call("lead", "PUT", "", { columns: [{ name: "开发", stages: ["fe", "be"] }], people: { demoflow: { xiaolin: "lin" } } });
  const changes = async () => (await call("lead", "GET", "")).json().changes;
  const [last, first, added] = await changes();
  expect([last.undoable, first.undoable, added.undoable]).toEqual([true, false, true]);
  expect(last).toMatchObject({ kind: "settings", by: { id: "lead", name: "小周" }, before: { columns: [{ name: "在做", stages: ["fe"] }], people: {} } });
  expect(added).toMatchObject({ kind: "source", before: null, after: { ...source, enabled: true } });
  expect((await call("lead", "PUT", "", last.before)).json()).toMatchObject({ columns: [{ name: "在做", stages: ["fe"] }], people: {}, assigned: [] });
  expect((await changes()).map((c: { undoable: boolean }) => c.undoable)).toEqual([true, false, true, true]);
});

it("推送和推进：管理者能打开、能看发过什么；谁来确认只有主人能改；看不到的群没有名字和原文；从直接发改回先确认", async () => {
  await call("lead", "PUT", "", { push: { nudge: { on: true, signals: ["demoflow:late"] } } });
  for (const user of ["lin", "outsider"]) {
    expect((await call(user, "GET", "/posts")).statusCode).toBe(403);
    expect((await call(user, "PUT", "", { push: { nudge: { on: false } } })).statusCode).toBe(403);
    expect((await call(user, "POST", "/posts/here")).statusCode).toBe(403);
  }
  expect((await call("lead", "PUT", "", { push: { status: { on: true } } })).body).toContain("先选好推送到哪个群");
  expect((await call("lead", "PUT", "", { push: { confirm: "managers" } })).statusCode).toBe(403);
  expect((await call("lead", "GET", "")).json()).toMatchObject({
    push: { status: { on: false }, nudge: { on: true, signals: ["demoflow:late"] }, confirm: "owner" }, pushing: { elsewhere: [], connected: false, managers: ["小周"], direct: [], progress: false },
  });
  // 只改一项，别的不动。
  expect((await call("lead", "PUT", "", { push: { nudge: { signals: [] } } })).json().push.nudge).toEqual({ on: true, signals: [] });

  const { id } = await addPost(app, { spaceId: "team", kind: "change", chatId: "oc_far", chatName: "别处的群", day: "2026-12-23", why: "有变化", text: "《导出》：已上线" });
  await setPost(app, id, { state: "sent", decidedBy: "owner", askId: null, sentAt: now() });
  await setKv(app.db, "tracking_direct:team:change:oc_far", JSON.stringify({ by: "owner", at: now(), chatName: "别处的群" }));
  const seen = (await call("lead", "GET", "/posts")).json();
  expect(seen).toMatchObject({ asks: [], waiting: 0, recent: [{ kind: "change", chat: null, text: null, state: "sent", direct: true, by: "主人", reply: null }], stuck: [] });
  expect((await call("lead", "GET", "")).json().pushing.direct).toMatchObject([{ kind: "change", chat: null, by: "主人" }]);
  expect((await call("lead", "POST", "/posts/confirm", { kind: "change", chatId: "oc_far" })).json()).toEqual({ ok: true });
  expect((await call("lead", "GET", "")).json().pushing.direct).toEqual([]);
});

it("提醒的标准：管理者能看能改、试一下、关掉插件的一种，改完马上按新的算；组员改不了，看得到的能说不对", async () => {
  await signIn(app, "lead");
  setStory(app, "S-1", { title: "列表页导出", assignee: { id: "xiaolin", email: "lin@example.com" }, stages: [{ id: "fe", since: "2020-01-01", due: "2020-02-01" }] });
  setStory(app, "S-2", { title: "改版", stages: [{ id: "ui" }] });
  await call("lead", "PUT", "/sources", { provider: STORIES, target: "shop", readBy: "lead" });
  await syncItemProviders(app); await pollObjects(app); await signalRound(app);
  const rows = async (user: string) => Object.fromEntries((await call(user, "GET", "/overview")).json().rows.map((r: { item: { id: string; title: string }; signals: { label: string }[] }) => [r.item.title, { id: r.item.id, signals: r.signals.map(s => s.label) }]));
  expect(await rows("lin")).toMatchObject({ "列表页导出": { signals: ["延期"] }, "改版": { signals: [] } });

  const settings = (await call("lead", "GET", "")).json();
  expect(settings).toMatchObject({ standards: { own: [], off: [] }, signals: { given: [{ key: "demoflow:late", label: "延期", source: "示例交付", object: "需求单" }, { key: "demoflow:unmerged" }], problems: [], canAsk: false } });
  expect(settings.signals.choices.stage).toContainEqual({ id: "fe", label: "前端开发" });
  const stuck = { id: "stuck", name: "停太久", tone: "danger", who: "stage", when: { all: [{ field: "stage", op: "in", value: ["fe", "be"] }, { field: "stayedDays", op: "gte", value: "5" }] }, ask: null };
  expect((await call("lin", "POST", "/standards/try", stuck)).statusCode).toBe(403);
  expect((await call("lead", "POST", "/standards/try", stuck)).json()).toMatchObject({ hits: [{ title: "列表页导出" }], hidden: 0, checked: 2, failed: 0 });
  expect((await call("lead", "PUT", "", { standards: { own: [{ ...stuck, ask: "两样都写" }], off: [] } })).statusCode).toBe(400);
  expect((await call("lin", "PUT", "", { standards: { own: [stuck], off: [] } })).statusCode).toBe(403);
  const saved = (await call("lead", "PUT", "", { standards: { own: [stuck], off: ["demoflow:late"] } })).json();
  expect(saved.signals.texts).toEqual({ stuck: "在“前端开发、后端开发”阶段，并且在一个阶段停了至少 5 个工作日" });
  const after = await rows("lin");
  expect(after["列表页导出"].signals).toEqual(["停太久"]);

  const itemId = after["列表页导出"].id;
  expect((await call("outsider", "POST", "/signals/dispute", { itemId, signal: "team:stuck" })).statusCode).toBe(403);
  expect((await call("lin", "POST", "/signals/dispute", { itemId, signal: "demoflow:late" })).statusCode).toBe(404);
  expect((await call("lin", "POST", "/signals/dispute", { itemId, signal: "team:stuck" })).json()).toEqual({ ok: true });
  expect(await one(app.db, "select user_id,signal,label from signal_feedback")).toEqual({ user_id: "lin", signal: "team:stuck", label: "停太久" });
  // 事项页：打得开这件事项的人才有。
  const page = async (user: string) => server.inject({ url: `/api/tracking/-/items/${itemId}/signals`, headers: await as(user) });
  expect((await page("lin")).json()).toMatchObject([{ label: "停太久", disputed: true, evidence: [{ text: expect.stringContaining("前端开发") }] }]);
  expect((await page("lead")).statusCode).toBe(404);
  // 撤回就是把改之前的写回去。
  const { changes } = (await call("lead", "GET", "")).json();
  expect(changes[0]).toMatchObject({ undoable: true, before: { standards: { own: [], off: [] } } });
});

it("效果：只有管团队跟踪的人看得到，时间段只有三档；看不到的群只有数", async () => {
  const post = await addPost(app, { spaceId: "team", kind: "change", chatId: "oc_team", chatName: "产研群", day: "2026-12-21", text: "上线了", why: "有变化" });
  await setPost(app, post.id, { state: "sent", decidedBy: "owner", decidedAt: now(), sentAt: now(), messageId: "om_1" });
  for (const user of ["lin", "outsider"]) expect((await call(user, "GET", "/effects?days=28")).statusCode).toBe(403);
  expect((await call("lead", "GET", "/effects?days=7")).statusCode).toBe(400);
  const seen = (await call("lead", "GET", "/effects?days=28")).json();
  expect(seen).toMatchObject({ few: 5, answerDays: 2, actDays: 5, flows: [], signals: [], tiers: { rows: [], changes: [] } });
  expect(seen.pushes[1]).toEqual({ kind: "change", rows: [{ tags: ["sent", "due"], line: null }] });
  // 群归到这个空间以后，管的人就看得到了。
  await setChatSettings(app, "lark", "oc_team", { spaceId: "team" });
  expect((await call("lead", "GET", "/effects?days=182")).json().pushes[1].rows[0].line).toMatchObject({ title: "产研群", note: "上线了" });
});

it("没有外部来源也能看到自己受理的本地事项。只订阅、未受理和别人看不到的内容分开", async () => {
  const list = async (user: string) => (await call(user, "GET", "/overview")).json();
  const spaces = async (user: string) => (await server.inject({ url: "/api/tracking/-/spaces", headers: await as(user) })).json();
  const plain = await upsertItem(app, undefined, { spaceId: "team", title: "普通待办", userId: "lin" }, "user");
  const local = await upsertItem(app, undefined, { spaceId: "team", title: "核对退款清单", userId: "lin" }, "user");
  await addItemEvent(app, local.id, "request", "已受理", "lead");
  await addItemEvent(app, local.id, "request", "补充受理记录", "lead");
  expect((await list("lin")).rows).toHaveLength(1);
  expect(await list("lin")).toMatchObject({ hasSources: false, columns: [{ key: "@local" }], rows: [{
    item: { id: local.id, canOpen: true }, owner: { id: "lin" }, objects: [], unreadable: false, request: { current: [] },
  }] });
  expect(JSON.stringify(await list("lin"))).not.toContain(plain.id);
  expect(await spaces("lin")).toEqual([{ id: "team", name: "项目 A" }]);
  expect(await spaces("lead")).toEqual([]);
  expect((await list("lead")).rows).toEqual([]);
  expect((await trackingOverview(app, "team", null)).rows).toEqual([]);
  await startFlow(app, local.id, { name: "核实", stages: [
    { id: "review", name: "逐项核对", by: "wait", fixed: false },
  ] }, { actor: "owner", userId: "lin" });
  const whole = (await server.inject("/api/tracking/team/overview")).json();
  expect(whole.rows[0].request).toMatchObject({ round: 1, current: [{ id: "review", name: "逐项核对" }] });
  await upsertItem(app, local.id, { status: "done" }, "user");
  expect((await list("lin")).rows).toHaveLength(1);
  expect((await trackingOverview(app, "team", "lin", Date.now() + 8 * 86400000)).rows).toEqual([]);
});
