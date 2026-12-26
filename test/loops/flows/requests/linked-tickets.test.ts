import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { extensions } from "../../../../src/kernel/modules/extension-points.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { advance, flowView, ownerAction, startFlow } from "../../../../src/loops/flows/engine.ts";
import { attachObject, detachObject, itemObjects, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { sweepTickets } from "../../../../src/loops/flows/requests/tickets.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import * as rules from "../../../../src/loops/rules/engine.ts";
import { BUILD, buildUrl, created, RELEASE, releaseUrl, setBuild, setRelease, setStory, signIn, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { yaml } from "../team/team-fixture.ts";
import { card, items, pending, propose, setup, submit, teardown, tickets, work } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
let min = 0;
const link = (kind: "build" | "release", key: string) => ({ kind, key, title: key, url: kind === "build" ? buildUrl(key) : releaseUrl(key) });
/** 过二十分钟再读一轮。 */
const poll = () => pollObjects(app, new Date(Date.now() + (min += 20) * 60_000));
const on = async (itemId: string) => (await all<{ key: string; via: string | null }>(app.db, "select o.key,m.via from item_materials m join flow_objects o on o.id=m.ref where m.item_id=? and m.kind='object' order by m.id", itemId)).map((r) => (r.via ? `(${r.key})` : r.key));
beforeEach(async () => { min = 0; app = await setup({ follows: true }); await signIn(app, "wang"); });
afterEach(async () => { vi.restoreAllMocks(); await teardown(app); });

describe("流程里等一种单子", () => {
  /** 小王的一件事，挂着需求单，两张开发单跟着来；流程按 `stages` 走。 */
  async function item(stages: object[]) {
    for (const key of ["D-1", "D-2"]) setBuild(app, key, { title: key });
    setStory(app, "S-1", { title: "列表页导出", links: [link("build", "D-1"), link("build", "D-2")] });
    await saveFlow(app, yaml("linked", [...stages, { id: "next", name: "后续", by: "wait" }]), "owner");
    const id = (await upsertItem(app, undefined, { title: "列表页导出", spaceId: "team", userId: "wang" }, "user")).id;
    await attachObject(app, id, storyUrl("S-1"), "wang");
    await poll();
    await startFlow(app, id, "linked", { actor: "user", userId: "wang" });
    await advance(app, id, "看一眼");
    return id;
  }
  const waiting = { id: "dev", name: "等开发", by: "wait", done: { object: BUILD, status: ["merged"] } };

  it("等“开发单已完成”：两张都完成才往下走，还差的写在这一段上", async () => {
    const id = await item([waiting]);
    setBuild(app, "D-1", { status: "merged" }); await poll();
    expect((await getStage(app, id, "dev")).state).toBe("doing");
    expect((await flowView(app, id)).stages[0].object).toMatchObject({ title: "D-2", statusLabel: "开发中" });
    setBuild(app, "D-2", { status: "merged" }); await poll();
    expect((await getStage(app, id, "dev")).state).toBe("done");
  });
  it("这一段由开发单带着走：跟着还差的那张，都合并了才算完", async () => {
    const id = await item([{ id: "dev", name: "开发", by: { object: BUILD } }]);
    const objectOf = async (title: string) => `object:${(await itemObjects(app, id, "wang")).find((o) => o.title === title)!.id}`;
    expect(await getStage(app, id, "dev")).toMatchObject({ state: "doing", by: await objectOf("D-1") });
    setBuild(app, "D-1", { status: "merged" }); await poll();
    expect(await getStage(app, id, "dev")).toMatchObject({ state: "doing", by: await objectOf("D-2") });
    setBuild(app, "D-2", { status: "merged" }); await poll();
    expect((await getStage(app, id, "dev")).state).toBe("done");
  });
  it("有人自己挂了一张的，照旧只看那张，不等跟着来的", async () => {
    const id = await item([waiting]);
    await attachObject(app, id, buildUrl("D-1"), "wang");
    setBuild(app, "D-1", { status: "merged" }); await poll();
    expect((await getStage(app, id, "dev")).state).toBe("done");
  });
  it("摘掉挡着的那张就往下走", async () => {
    const id = await item([waiting]);
    setBuild(app, "D-1", { status: "merged" }); await poll();
    expect((await getStage(app, id, "dev")).state).toBe("doing");
    await detachObject(app, id, (await itemObjects(app, id, "wang")).find((o) => o.title === "D-2")!.id, "wang");
    await advance(app, id, "摘掉了一张");
    expect((await getStage(app, id, "dev")).state).toBe("done");
  });
  it("结束在别处的（回滚的发布单）不挡着；重开以后要有一张重新走到", async () => {
    for (const key of ["R-1", "R-2"]) setRelease(app, key, { title: key });
    const id = await item([{ id: "ship", name: "等上线", by: "wait", done: { object: RELEASE, status: ["released"] } }]);
    setStory(app, "S-1", { links: [link("release", "R-1"), link("release", "R-2")] }); await poll();
    setRelease(app, "R-1", { status: "rolledback" }); await poll();
    expect((await getStage(app, id, "ship")).state).toBe("doing");
    setRelease(app, "R-2", { status: "released" }); await poll();
    expect((await getStage(app, id, "ship")).state).toBe("done");
    await run(app.db, "update flow_objects set changed_at='2026-01-01T00:00:00.000Z'");
    await ownerAction(app, id, "ship", "reopen", "再发一次", "wang");
    expect((await getStage(app, id, "ship")).state).toBe("doing");
  });
});

describe("受理来的需求", () => {
  async function accepted() {
    await propose(app, "wang");
    await submit(app, await card(app));
    await work(app);
    return (await items(app)).at(-1)!.id;
  }
  async function coding(itemId: string, branch: string) {
    const r = await createRun(app, { kind: "code", spaceId: "team", title: "加导出", userId: "wang", input: { task: "加导出", repos: ["team"], itemId } });
    await run(app.db, "update runs set status='done', output=? where id=?", JSON.stringify({ worktrees: [{ space: "team", path: "", branch, base: "main", commits: true, newBranch: true }] }), r.id);
    await run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'run',?,'','{}','agent',?)", itemId, r.id, new Date().toISOString());
  }
  it("替人建的开发单需求单也关联着：只挂一次，算人挂的，那边不再关联也不撤", async () => {
    const id = await accepted();
    await coding(id, "feat/export"); await advance(app, id, "有了分支"); await work(app);
    expect(await on(id)).toEqual(["S-100", "B-101"]);
    setStory(app, "S-100", { links: [link("build", "B-101")] }); await poll();
    expect(await on(id)).toEqual(["S-100", "B-101"]);
    setStory(app, "S-100", { links: [] }); await poll();
    expect(await on(id)).toEqual(["S-100", "B-101"]);
  });
  it("建好了、还没记下来的时候先从需求单跟了进来：建单收尾时改成人挂的，不重复", async () => {
    const id = await accepted();
    await coding(id, "feat/export"); await advance(app, id, "有了分支"); await work(app);
    await run(app.db, "delete from item_materials where item_id=? and ref=(select id from flow_objects where key='B-101')", id);
    await run(app.db, "update item_tickets set state='agreed',object_id=null where kind=?", BUILD);
    setStory(app, "S-100", { links: [link("build", "B-101")] }); await poll();
    expect(await on(id)).toEqual(["S-100", "(B-101)"]);
    for (const attach of extensions("importedObject")) await attach(app, { itemId: id, kind: BUILD, key: "B-101", title: "B-101", link: buildUrl("B-101") });
    expect(await on(id)).toEqual(["S-100", "B-101"]);
  });
  it("需求单下面已经有开发单了，同意过的也不再建一张", async () => {
    const id = await accepted();
    setBuild(app, "D-1", { title: "D-1" }); setStory(app, "S-100", { links: [link("build", "D-1")] }); await poll();
    await coding(id, "feat/export"); await sweepTickets(app); await advance(app, id, "有了分支"); await work(app);
    expect(created(app).map((c) => c.kind)).toEqual(["stories"]);
    expect((await tickets(app)).find((t) => t.kind === BUILD)).toMatchObject({ state: "made", object_id: (await itemObjects(app, id, "wang")).find((o) => o.kind === BUILD)!.id });
    expect(await pending(app, "request-ticket")).toEqual([]);
  });
  it("两张发布单跟着来：都走完才说上线了，只说一次；回滚了一张、另一张发出去的算上线", async () => {
    const id = await accepted(), told = async () => (await itemEvents(app, id)).filter((e) => e.kind === "request-told").map((e) => e.text);
    for (const key of ["R-1", "R-2"]) setRelease(app, key, { title: key });
    setStory(app, "S-100", { links: [link("release", "R-1"), link("release", "R-2")] }); await poll();
    setRelease(app, "R-1", { status: "released" }); await poll();
    expect(await told()).toEqual([]);
    setRelease(app, "R-2", { status: "rolledback" }); await poll();
    expect(await told()).toEqual([expect.stringContaining("已上线：发布单《R-1》已发布")]);
  });
});

it("规则：跟着来的第一次读到不算新单子进来，之后变了状态照常告诉规则", async () => {
  const heard: string[] = [];
  vi.spyOn(rules, "dispatchRuleEvent").mockImplementation(async (_app, e) => { heard.push(`${e.object!.title} ${e.object!.change}`); return undefined as never; });
  setBuild(app, "D-1", { title: "D-1" }); setStory(app, "S-1", { title: "S-1", links: [link("build", "D-1")] });
  await signIn(app, "owner");
  const id = (await upsertItem(app, undefined, { title: "列表页导出", spaceId: "team", userId: "owner" }, "user")).id;
  await attachObject(app, id, storyUrl("S-1"), "owner"); await poll();
  expect(await on(id)).toEqual(["S-1", "(D-1)"]);
  expect(heard).toEqual(["S-1 new"]);
  setBuild(app, "D-1", { status: "merged" }); await poll();
  expect(heard).toEqual(["S-1 new", "D-1 status"]);
});
