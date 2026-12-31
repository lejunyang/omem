import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { removeMember } from "../../../../src/core/users.ts";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { advance, ownerAction, startFlow } from "../../../../src/loops/flows/engine.ts";
import { attachObject, itemObjects, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { sweepTickets } from "../../../../src/loops/flows/requests/tickets.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { breakCreate, breakTickets, BUILD, buildUrl, created, releaseUrl, setBuild, setRelease, setStory, signIn, signOut, STORIES, STORY, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { yaml } from "../team/team-fixture.ts";
import { card, execute, items, pending, propose, setup, submit, teardown, tickets, TWEAK, work } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
beforeEach(async () => { app = await setup(); await signIn(app, "wang"); });
afterEach(() => teardown(app));

/** 小王受理了一件，返回事项编号；单子还没建。 */
async function accepted(args: Record<string, unknown> = {}, patch: Record<string, unknown> = {}) {
  await propose(app, "wang", args);
  await submit(app, await card(app), patch);
  return (await items(app)).at(-1)!.id;
}
/** 事项上有了一次编码交办，工作在 `branch` 上。 */
async function coding(itemId: string, branch: string, userId = "wang") {
  const r = await createRun(app, { kind: "code", spaceId: "team", title: "加导出", userId, input: { task: "加导出", repos: ["team"], itemId } });
  await run(app.db, "update runs set status='done', output=? where id=?", JSON.stringify({ worktrees: [{ space: "team", path: "", branch, base: "main", commits: true, newBranch: true }] }), r.id);
  await run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'run',?,'','{}','agent',?)", itemId, r.id, new Date().toISOString());
}
const oneRun = async () => (await one<{ id: string }>(app.db, "select id from runs where kind='flows-request' order by created_at desc,rowid desc limit 1"))!.id;

it("有了分支自动建开发单并关联需求单，全程只点一次", async () => {
  const id = await accepted();
  await work(app);
  await sweepTickets(app);
  expect(await work(app)).toBe(0);
  await coding(id, "feat/export");
  await advance(app, id, "有了分支");
  await work(app);
  expect(created(app)).toMatchObject([{ kind: "stories", id: "S-100" }, { kind: "builds", by: "wang", fields: { title: "列表页加导出按钮", branch: "feat/export", story: "S-100" } }]);
  expect((await itemObjects(app, id, "wang")).map((o) => o.link)).toEqual([buildUrl("B-101"), storyUrl("S-100")]);
  expect(await getStage(app, id, "build")).toMatchObject({ state: "doing" });
  setBuild(app, "B-101", { status: "merged" });
  await pollObjects(app, new Date(Date.now() + 3_600_000));
  expect((await getStage(app, id, "build")).state).toBe("done");
  expect(await pending(app, "request-ticket")).toEqual([]);
  expect(await all(app.db, "select 1 from asks where status='answered'")).toHaveLength(1);
});

it("建到一半断开：查到已经建了就认下，不建第二张，也不来问", async () => {
  breakCreate(app, "lost");
  const id = await accepted();
  await work(app);
  expect(created(app)).toHaveLength(1);
  expect((await tickets(app))[1]).toMatchObject({ kind: STORY, state: "made" });
  expect((await itemObjects(app, id, "wang")).map((o) => o.link)).toEqual([storyUrl("S-100")]);
  expect(await pending(app, "request-ticket")).toEqual([]);
});

it("进程断在建单中间：重启以后先查再说，两次运行也只有一张", async () => {
  const id = await accepted(), first = await oneRun();
  // 建成了，结果还没写下来进程就没了。
  await execute(app, first);
  await run(app.db, "update item_tickets set state='calling',object_id=null where kind=?", STORY);
  await run(app.db, "delete from item_materials where kind='object'");
  await execute(app, first);
  expect(created(app)).toHaveLength(1);
  expect(await itemObjects(app, id, "wang")).toHaveLength(1);
  // 同时来的两次只有一次调得到工具，别的运行也抢不走。
  await accepted({ title: "第二件" });
  const second = await oneRun();
  await Promise.all([execute(app, second), execute(app, second), execute(app, first)]);
  expect(created(app)).toHaveLength(2);
});

it("另一台设备上同意的不在这台建；要在这台上建先问，而且先查有没有建过", async () => {
  const id = await accepted();
  await work(app);
  await run(app.db, "update item_tickets set node='other',state='agreed',object_id=null,run_id=null where kind=?", STORY);
  await run(app.db, "delete from item_materials where kind='object'");
  await sweepTickets(app);
  expect(await work(app)).toBe(0);
  await ownerAction(app, id, "story", "reopen", "再来一次", "wang");
  const ask = await card(app, "request-ticket", "wang");
  expect(ask.question).toContain("另一台设备上同意的");
  await submit(app, ask);
  await work(app);
  // 幂等键在哪台设备上都一样，查到的就是那边建的那张。
  expect(created(app)).toHaveLength(1);
  expect((await itemObjects(app, id, "wang")).map((o) => o.link)).toEqual([storyUrl("S-100")]);
});

it("建成但读不到：挂上、标出来，不再建，读得到以后自己好", async () => {
  breakCreate(app, "unread");
  const id = await accepted();
  await work(app);
  await sweepTickets(app);
  await work(app);
  expect(created(app)).toHaveLength(1);
  expect(await itemObjects(app, id, "wang")).toMatchObject([{ statusLabel: "还没读到", readAt: null }]);
  expect((await itemEvents(app, id)).some((e) => e.text.startsWith("需求单建好了，但现在读不到"))).toBe(true);
  breakTickets(app, []);
  await pollObjects(app, new Date(Date.now() + 3_600_000));
  expect(await itemObjects(app, id, "wang")).toMatchObject([{ status: "active", unreadable: false }]);
});

it("没建成的说清原因，在卡上改了再试；中途退出登录也先问，不换成别人的", async () => {
  await signIn(app, "owner", "all");
  await accepted();
  await signOut(app, "wang");
  await work(app);
  const ask = await card(app, "request-ticket");
  expect(ask).toMatchObject({ userId: "wang" });
  expect(ask.question).toContain("你还没有连接");
  await expect(submit(app, ask)).rejects.toThrow("你还没有连接");
  await signIn(app, "wang");
  await submit(app, ask, { f_priority: "高" });
  await work(app);
  expect(created(app)).toMatchObject([{ by: "wang", fields: { priority: "P1" } }]);
  // 不建的，之后也不再问。
  const other = await accepted({ title: "第二件" });
  await signOut(app, "wang");
  await work(app);
  await submit(app, await card(app, "request-ticket"), { decide: "不建" });
  await signIn(app, "wang");
  await sweepTickets(app);
  await advance(app, other, "再看一遍");
  expect(await work(app)).toBe(0);
  expect((await getStage(app, other, "story")).note).toContain("这次不替你建需求单");
  await attachObject(app, other, storyUrl("S-100"), "wang");
  expect((await getStage(app, other, "story")).state).toBe("done");
});

it("建之前需求改过，和同意的不一样，再问一次；要建的那张已经有人挂上就用它", async () => {
  const id = await accepted();
  await upsertItem(app, id, { title: "列表页和详情页都加导出" }, "user");
  await work(app);
  const ask = await card(app, "request-ticket", "wang");
  expect(ask.question).toContain("「标题」和你同意的时候不一样了");
  expect(created(app)).toEqual([]);
  setStory(app, "S-7", { title: "自己建的" });
  await attachObject(app, id, storyUrl("S-7"), "wang");
  await sweepTickets(app);
  expect(await getAsk(app, ask.id)).toMatchObject({ status: "cancelled", result: "已经挂上了需求单" });
  expect((await tickets(app))[1]).toMatchObject({ kind: STORY, state: "made" });
  expect(created(app)).toEqual([]);
});

it("点头的人离开了空间：不再用他的登录，换事项主人点头", async () => {
  const id = await accepted({ owner: "小林" });
  await removeMember(app, "team", "wang");
  await work(app);
  expect(created(app)).toEqual([]);
  const ask = await card(app, "request-ticket", "lin");
  expect(ask.question).toContain("小王同意过建，但已经不在这个空间里了");
  await signIn(app, "lin");
  await submit(app, ask);
  await work(app);
  expect(created(app).map((c) => c.by)).toEqual(["lin"]);
  expect(await itemObjects(app, id, "lin")).toHaveLength(1);
});

it("流程走到要建单、受理卡上没列的，先问事项主人；没写 create 的照旧等人挂", async () => {
  await saveFlow(app, yaml("late", [TWEAK[0], { ...TWEAK[3], needs: ["story"] }]), "owner");
  const id = (await upsertItem(app, undefined, { title: "手建的事项", detail: "做点什么", spaceId: "team", userId: "wang" }, "user")).id;
  await startFlow(app, id, "late", { actor: "owner", userId: "wang" });
  expect(await getStage(app, id, "story")).toMatchObject({ state: "doing", waitingOn: "owner", note: "建需求单之前要先答一张卡" });
  const ask = await card(app, "request-ticket", "wang");
  expect(ask.question).toContain("还没有人同意过建");
  await advance(app, id, "再看一遍");
  expect((await card(app, "request-ticket")).id).toBe(ask.id);
  expect(await work(app)).toBe(0);
  await submit(app, ask);
  await work(app);
  expect(created(app)).toMatchObject([{ by: "wang", fields: { title: "手建的事项", detail: "做点什么" } }]);
  expect((await getStage(app, id, "story")).state).toBe("done");
  expect(await getStage(app, id, "release")).toMatchObject({ state: "doing", note: "还没有关联发布单：把链接发给助手，或在事项页挂上" });
  expect(await pending(app, "request-ticket")).toEqual([]);
});

it("团队订阅拉到替他建的那张单子，跟的是原来那件事项，不另建", async () => {
  const id = await accepted();
  await work(app);
  await signIn(app, "owner");
  const source = (await saveSource(app, "team", "owner", { provider: STORIES, target: "shop", readBy: "owner", enabled: true })).id;
  setStory(app, "S-9", { title: "别人在那边建的" });
  await syncTeamTarget(app, source);
  expect((await items(app)).map((i) => i.title).sort()).toEqual(["列表页加导出按钮", "别人在那边建的"]);
  expect(await one(app.db, "select item_id id from external_item_links where external_key='S-100'")).toEqual({ id });
  expect((await getItem(app, id)).userId).toBe("wang");
});

it("发布单到了终态：回到群里那句话下面告诉他，先给主人看过；再问要不要把需求单推到完成", async () => {
  const id = await accepted();
  await work(app);
  setRelease(app, "R-1", { title: "一月第一版" });
  await attachObject(app, id, releaseUrl("R-1"), "wang");
  expect(await pending(app, "request-tell")).toEqual([]);
  setRelease(app, "R-1", { status: "released" });
  await pollObjects(app, new Date(Date.now() + 3_600_000));
  const tell = await card(app, "request-tell", "owner");
  expect(tell.question).toContain("你提的「列表页加导出按钮」上线了：发布单《一月第一版》已发布");
  const { registerChannel } = await import("../../../../src/kernel/channels/registry.ts");
  const sent: unknown[] = [];
  const off = registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, direct: () => null, send: async (to: unknown, text: string) => { sent.push([to, text]); return { channel: "lark", chatId: "oc_req", messageId: "om_out" }; } } as never);
  await answerAsk(app, tell.id, { choice: 0, by: "owner" });
  off();
  expect(sent).toMatchObject([[{ chatId: "oc_req", replyTo: expect.stringMatching(/^om_/), underMessage: {} }, expect.stringContaining("上线了")]]);
  const finish = await card(app, "request-finish", "wang");
  expect(finish.options.map((o) => o.label)).toEqual(["推到已上线", "先不动"]);
  await expect(answerAsk(app, finish.id, { choice: 0, by: "owner" })).rejects.toThrow("只有用他登录建单的人");
  await answerAsk(app, finish.id, { choice: 0, by: "wang" });
  expect((await getAsk(app, finish.id)).result).toBe("改好了，现在是「已上线」");
  // 需求单自己到了终态不再说第二遍。
  expect(await pending(app, "request-tell")).toEqual([]);
  expect(await all(app.db, "select actor from audit_events where action='object.action'")).toEqual([{ actor: "wang" }]);
});

it("等群回执确认时提出人已离开，不能再按原卡发送", async () => {
  const id = await accepted({ owner: "小林" });
  await work(app);
  setRelease(app, "R-1", { title: "一月第一版" });
  await signIn(app, "lin");
  await attachObject(app, id, releaseUrl("R-1"), "lin");
  setRelease(app, "R-1", { status: "released" });
  await pollObjects(app, new Date(Date.now() + 3_600_000));
  const tell = await card(app, "request-tell", "owner");
  await removeMember(app, "team", "wang");
  await expect(answerAsk(app, tell.id, { choice: 0, by: "owner" })).rejects.toThrow("提出人已无权");
});

it("回滚了只告诉结果，不提推到完成；私聊里提的直接通知他", async () => {
  const id = await accepted();
  await work(app);
  await run(app.db, "update conversations set settings=json_set(settings,'$.group',json('false'))");
  setRelease(app, "R-1", { title: "一月第一版" });
  await attachObject(app, id, releaseUrl("R-1"), "wang");
  setRelease(app, "R-1", { status: "rolledback" });
  await pollObjects(app, new Date(Date.now() + 3_600_000));
  expect(await pending(app, "request-tell")).toEqual([]);
  expect(await pending(app, "request-finish")).toEqual([]);
  expect(await one(app.db, "select body from notifications where user_id='wang' order by rowid desc")).toEqual({ body: expect.stringContaining("这次没有上线：发布单《一月第一版》已回滚") });
});
