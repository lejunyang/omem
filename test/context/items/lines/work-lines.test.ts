import { seqFind, seqFlatMap, seqMap } from "../../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { CODE_STARTERS } from "../../../../src/agents/tool-help.ts";
import { getContext, itemContext, saveContext } from "../../../../src/loops/intake/listen.ts";
import { foldChildContexts, itemChats } from "../../../../src/loops/intake/listen-items.ts";
import { assistDue, refreshLine } from "../../../../src/loops/intake/listen-assist.ts";
import { trackProblem } from "../../../../src/loops/intake/listen-problems.ts";
import { defineMetric, recordPoints } from "../../../../src/context/metrics/metrics.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { ownerAction, reportStage, startFlow } from "../../../../src/loops/flows/engine.ts";
import { addChange, lineTimeline } from "../../../../src/context/items/changes/changes.ts";
import { otherRefs } from "../../../../web/src/modules/work/lib/work.ts";
import { itemExpiry } from "../../../../src/context/items/changes/expiry.ts";
import { AUTO_NEXT_PER_DAY, decideNext, dissolveLine, keepLine, lineNextDue, nextOf, nextRunDone, proposeLines, submitLineState, TENTATIVE_MAX } from "../../../../src/context/items/work/lines.ts";
import { askLineEnd } from "../../../../src/context/items/changes/lifecycle.ts";
import { isTentative, releaseLine } from "../../../../src/context/items/tentative.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { setParent } from "../../../../src/context/items/parent.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { rootOf } from "../../../../src/context/items/tree.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
const servers: FastifyInstance[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  await new Promise((r) => setImmediate(r));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});
const fresh = async () => { const app = await testApp(); apps.push(app); app.config.flows.autoAdvance = 20; return app; };
const owner = { actor: "owner", userId: "owner" };
const agent = { actor: "assistant", userId: "owner" };
const flow = (app: App) => saveFlow(app, YAML.stringify({ id: "demo", name: "示例交付", stages: [{ id: "code", name: "编码", by: "wait" }, { id: "test", name: "测试", by: "wait" }, { id: "end", name: "结束", by: "wait" }] }), "owner");
/** A captured group chat with one message, linked to an item. */
async function chat(app: App, itemId: string, chatId: string) {
  const src = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${chatId}`, title: `${chatId} 讨论`, lines: ["开始"], meta: { chatId } });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,content,create_ms) values(?,?,?,1,'user','小王','开始',?)", `m_${chatId}`, chatId, src.id, Date.now() - 3600_000);
  await addMaterials(app, itemId, [{ kind: "source", ref: src.id }], "owner");
  return src;
}
const running = async (app: App, kind: Parameters<typeof createRun>[1]["kind"], input: Record<string, unknown> = {}) => {
  const r = await createRun(app, { userId: "owner", kind, spaceId: "personal", title: "测试", input });
  await run(app.db, "update runs set status = 'running' where id = ?", r.id);
  return r;
};

describe("工作线：上下层", () => {
  it("挂到工作线下面，最多三层，不能成环，不能挂到别人的事项下", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    const bug = await upsertItem(app, undefined, { title: "运费退了两次" }, "user");
    const deeper = await upsertItem(app, undefined, { title: "再下一层" }, "user");
    await setParent(app, req.id, line.id);
    await setParent(app, bug.id, req.id);
    expect((await getItem(app, bug.id)).parentId).toBe(req.id);
    expect(await rootOf(app, bug.id)).toBe(line.id);
    await expect(() => setParent(app, deeper.id, bug.id)).rejects.toThrow(/最多三层/);
    await expect(() => setParent(app, line.id, bug.id)).rejects.toThrow(/成环/);
    await expect(() => setParent(app, line.id, line.id)).rejects.toThrow(/自己/);
    const other = await upsertItem(app, undefined, { title: "别人的", userId: "member" } as never, "user");
    await expect(() => setParent(app, other.id, line.id)).rejects.toThrow(/同一个人/);
    // A line never expires: with everything under it done it goes into 观察, and its lifecycle ends it (items/lifecycle.ts).
    expect(await itemExpiry(app, await getItem(app, line.id))).toBeNull();
    for (const id of [bug.id, req.id]) await upsertItem(app, id, { status: "done" }, "user");
    expect(await itemExpiry(app, await getItem(app, line.id))).toBeNull();
    expect((await getItem(app, line.id)).phase).toBe("watching");
    expect(await all(app.db, "select text from item_events where item_id = ? and text like '归到「%'", req.id)).toEqual([{ text: "归到「示例商城 · 退款改造」下面" }]);
    expect(await all(app.db, "select text from item_events where item_id = ? and text like '%归到这里'", req.id)).toEqual([{ text: "「运费退了两次」归到这里" }]);
  });

  it("upsert_item 带 parent；后台运行不能自己建工作线", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A 上线" }, "user");
    const own: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "user", userId: "owner" };
    const made = await callTool(own, "upsert_item", { title: "接口联调", parent: line.id });
    expect(made.isError).toBe(false);
    expect(made.text).toContain("归到");
    const id = /事项 (i\w+)/.exec(made.text)![1];
    expect((await getItem(app, id)).parentId).toBe(line.id);
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "后台", input: { spec: "assistant", task: "x" } });
    const bg: ToolContext = { ...own, runId: r.id, actor: "agent" };
    const refused = await callTool(bg, "upsert_item", { kind: "line", title: "助手自己想的线", why: "本人近况里的线" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("工作线只由本人建");
    const listed = await callTool(own, "list_items", { parent: line.id });
    expect(listed.text).toContain("上层");
    const read = JSON.parse((await callTool(own, "read_item", { item_id: line.id })).text);
    expect(read.children.map((c: { id: string }) => c.id)).toEqual([id]);
  });
});

describe("工作线：关注只建在顶层", () => {
  it("子事项开始流程，建的是工作线的关注，群连子事项的一起收", async () => {
    const app = await fresh();
    await flow(app);
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    await chat(app, line.id, "oc_line");
    await chat(app, req.id, "oc_req");
    await setParent(app, req.id, line.id);
    await startFlow(app, req.id, "demo", owner);
    expect(await itemContext(app, req.id)).toBeNull();
    const top = (await itemContext(app, line.id))!;
    expect(top.status).toBe("active");
    expect(top.chats.sort()).toEqual(["oc_line", "oc_req"]);
    expect((await itemChats(app, line.id)).sort()).toEqual(["oc_line", "oc_req"]);
  });

  it("挂到线下以后，子事项原来的关注把案例搬到顶层并暂停；再跑一遍不变", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A" }, "user");
    const bug = await upsertItem(app, undefined, { title: "缺陷一" }, "user");
    await chat(app, bug.id, "oc_bug");
    const own = await saveContext(app, { kind: "item", itemId: bug.id, name: "缺陷一", chats: ["oc_bug"] });
    await run(app.db, "insert into reply_samples(id, channel, chat_id, chat_kind, ask, last_ms, created_at, context_id) values('case_1','lark','oc_bug','group','怎么退运费',?,?,?)", Date.now(), new Date().toISOString(), own.id);
    await setParent(app, bug.id, line.id);
    const top = (await itemContext(app, line.id))!;
    expect(top).toBeTruthy();
    expect(top.knobs.reply).toBe("none");
    expect(top.chats).toEqual(["oc_bug"]);
    expect((await one<{ context_id: string }>(app.db, "select context_id from reply_samples where id = 'case_1'"))!.context_id).toBe(top.id);
    const paused = (await getContext(app, own.id))!;
    expect(paused.status).toBe("paused");
    expect(paused.note).toContain("已并进");
    expect(await foldChildContexts(app)).toBe(0);
  });
});

describe("工作线：时间线", () => {
  it("把线和下面各项的变化合在一起：阶段做完、卡住、指标越过门槛、在跟的问题有了结论", async () => {
    const app = await fresh();
    await flow(app);
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    await setParent(app, req.id, line.id);
    await startFlow(app, req.id, "demo", owner);
    await reportStage(app, req.id, "code", { state: "done", note: "退款单加了运费一栏", evidence: [(await createRun(app, { userId: "owner", kind: "agent", title: "编码" })).id] }, agent);
    await reportStage(app, req.id, "test", { state: "blocked", note: "测试环境起不来", waitingOn: "本人给测试账号" }, agent);
    const m = await defineMetric(app, { name: "退款失败数", query: "示例：退款失败的单数", itemId: line.id, direction: "down-good", threshold: 0.5 } as never);
    for (const [i, v] of [10, 12, 11, 9, 10].entries()) await recordPoints(app, m.id, [{ value: v, at: new Date(Date.now() - (6 - i) * 86400_000).toISOString() }]);
    await recordPoints(app, m.id, [{ value: 30 }]);
    const c = await saveContext(app, { kind: "item", itemId: line.id, chats: ["oc_line"] });
    const r = await running(app, "agent", { conversationId: c.conversationId });
    await trackProblem(app, r.id, { chat_id: "oc_line", title: "运费口径", state: "waiting", awaiting: "小王确认", done_when: "小王回复" });
    await trackProblem(app, r.id, { chat_id: "oc_line", title: "运费口径", state: "closed", conclusion: "按实付运费退" });
    const t = await lineTimeline(app, line.id);
    const summaries = t.map((x) => x.summary);
    expect(summaries).toContain("「编码」做完");
    expect(summaries.some((s) => s.startsWith("「测试」卡住"))).toBe(true);
    expect(t.find((x) => x.summary.startsWith("「测试」卡住"))!.next).toBe("在工作页上处理这一段");
    expect(t.filter((x) => x.origin === "flow").every((x) => x.itemId === req.id && x.itemTitle === "退款单显示运费" && x.lineId === line.id && x.type === "stage")).toBe(true);
    expect(t.some((x) => x.origin === "metric" && x.type === "result")).toBe(true);
    expect(t.find((x) => x.origin === "problem")).toMatchObject({ type: "resolved", itemId: line.id });
    expect(t.every((x) => x.status === "noted")).toBe(true);
    expect(t.map((x) => x.at)).toEqual([...t.map((x) => x.at)].sort().reverse());
    const cards = (await listAsks(app, { status: "pending" })).filter((ask) => ["item-follow", "flow-stage"].includes(ask.handler ?? ""));
    expect(cards.map((ask) => ask.stageCard)).toEqual([expect.objectContaining({ title: "「测试」卡住了", flowUrl: `#/items/${req.id}/flow?stage=test` })]);
    expect(await all(app.db, "select id from notifications where json_extract(context, '$.view') = 'flow'")).toHaveLength(0);
  });
});

describe("工作线：现状和下一步", () => {
  it("每天看一次顶层的线（子事项不单独看），交的现状存在线上，旧的没开始的下一步过期", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造", detail: "12 月上线" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    await setParent(app, req.id, line.id);
    // 只看不动手: its steps wait for the owner (with 能做就做 the host starts the read-only ones, next test).
    await saveContext(app, { kind: "item", itemId: line.id, knobs: { assist: "suggest" } });
    const ids = await assistDue(app);
    expect(ids).toHaveLength(1);
    const r = await getRun(app, ids[0]);
    expect(r.input.lineState).toBe(line.id);
    expect(String(r.input.task)).toContain("submit_line_state");
    expect(String(r.input.task)).toContain("退款单显示运费");
    expect((r.input.assistantScope as { denyTools: string[] }).denyTools).toEqual(expect.arrayContaining(["notify", "lark_send", "delegate_code"]));
    await run(app.db, "update runs set status = 'running' where id = ?", r.id);
    await submitLineState(app, r.id, { now: "截至今天，运费一栏做完，等测试账号", people: [{ name: "小王", role: "负责后端" }], weeks: [{ label: "本周·至今3天", text: "做完运费一栏" }], next: [{ text: "读退款回调文档，确认重试次数", why: "测试卡在回调", refs: [], kind: "read" }, { text: "补运费的测试", why: "", refs: [], kind: "test" }] });
    const first = await nextOf(app, line.id);
    expect(first).toHaveLength(2);
    expect((await getItem(app, line.id)).now).toMatchObject({ text: "截至今天，运费一栏做完，等测试账号", people: [{ name: "小王", role: "负责后端" }], runId: r.id });
    await submitLineState(app, r.id, { now: "截至今天，等测试账号", next: [{ text: "问小王要测试账号", why: "测试卡住两天", refs: [], kind: "ask" }] });
    expect((await nextOf(app, line.id)).map((n) => n.text)).toEqual(["问小王要测试账号"]);
    expect(await nextOf(app, line.id, ["expired"])).toHaveLength(2);
    expect(await all(app.db, "select id from notifications")).toHaveLength(0);
    // A work item under the line has no look of its own, and a line's 关注 is made on 更新.
    await expect(async () => submitLineState(app, (await createRun(app, { userId: "owner", kind: "agent", title: "x", input: { lineState: req.id } })).id, { now: "x" })).rejects.toThrow();
    const lone = await upsertItem(app, undefined, { title: "项目 A" }, "user");
    const again = await refreshLine(app, lone.id, "owner");
    expect((await getRun(app, again.id)).input.lineState).toBe(lone.id);
    expect((await itemContext(app, lone.id))!.knobs).toMatchObject({ reply: "none", assist: "act" });
    await expect(refreshLine(app, req.id, "owner")).rejects.toThrow(/工作线上更新/);
  });

  it("不用本人点头的下一步助手自己开始，做完不通知；要点头的才上卡，一句人话；只建议的线每步都等本人", async () => {
    const app = await fresh();
    app.config.timezone = "Asia/Shanghai";
    app.config.notify.laterTimes = ["09:30"];
    const a = await upsertItem(app, undefined, { kind: "line", title: "项目 A" }, "user");
    const b = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const doc = await appendToSource(app, { spaceId: "personal", kind: "doc", uri: "doc:budget", title: "对账任务记录", lines: ["预算用完"] });
    await submitLineState(app, (await running(app, "agent", { lineState: a.id })).id, { now: "截至今天", next: [{ text: "读接口文档", why: "依据", refs: [], kind: "read" }, { text: "改重试逻辑", why: "依据", refs: [], kind: "code" }] });
    await submitLineState(app, (await running(app, "agent", { lineState: b.id })).id, { now: "截至今天", next: [
      { text: "看退款失败数", why: "依据", refs: [], kind: "data" },
      { text: "给对账任务追加 50 元的预算再跑一遍", why: "上一轮预算用完了", refs: [`src:${doc.id}#L1`], kind: "test", ask: "对账重跑要再加 50 元预算，加吗？" },
    ] });
    const read = (await nextOf(app, a.id)).find((n) => n.kind === "read")!, code = (await nextOf(app, a.id)).find((n) => n.kind === "code")!;
    const data = (await nextOf(app, b.id)).find((n) => n.kind === "data")!, budget = (await nextOf(app, b.id)).find((n) => n.kind === "test")!;
    expect([read.status, code.status, data.status, budget.status]).toEqual(["doing", "open", "doing", "open"]);
    expect(budget).toMatchObject({ ask: "对账重跑要再加 50 元预算，加吗？", refs: [`src:${doc.id}#L1`] });
    const auto = await all<{ id: string; input: string }>(app.db, "select id, input from runs where json_extract(input, '$.lineNextAuto') = 1 order by created_at");
    expect(auto.map((r) => JSON.parse(r.input).lineNext).sort()).toEqual([read.id, data.id].sort());
    const morning = new Date("2026-11-20T00:00:00Z"); // 08:00 where the owner is: not yet
    expect(await lineNextDue(app, morning, "owner")).toBeNull();
    const ask = (await lineNextDue(app, new Date("2026-11-20T02:00:00Z"), "owner"))!;
    // Only what waits for the owner, each as its question.
    expect(ask.ui!.fields!.map((f) => f.id).sort()).toEqual([code.id, budget.id].sort());
    expect(ask.ui!.fields!.find((f) => f.id === budget.id)!.label).toBe("「示例商城 · 退款改造」对账重跑要再加 50 元预算，加吗？");
    expect(await lineNextDue(app, new Date("2026-11-20T05:00:00Z"), "owner")).toBeNull();
    await answerAsk(app, ask.id, { value: { [code.id]: "就这么做", [budget.id]: "不用" }, by: "owner" });
    const runs = await all<{ id: string; lane: string; input: string }>(app.db, "select id, lane, input from runs where json_extract(input, '$.lineNext') is not null order by created_at");
    expect(runs).toHaveLength(3);
    const readDeny = JSON.parse(runs.find((r) => JSON.parse(r.input).lineNext === read.id)!.input).assistantScope.denyTools as string[];
    const codeDeny = JSON.parse(runs.find((r) => JSON.parse(r.input).lineNext === code.id)!.input).assistantScope.denyTools as string[];
    for (const t of ["lark_send", "lark_card", "lark_write", "lark_invite", "save_rule", "set_chat_watch", ...CODE_STARTERS]) expect(readDeny).toContain(t);
    expect(codeDeny).not.toContain("delegate_code");
    expect((await nextOf(app, a.id)).map((n) => n.status)).toEqual(["doing", "doing"]);
    // A step it started itself ends quietly; one the owner started tells them the conclusion.
    await saveContext(app, { kind: "item", itemId: a.id });
    await nextRunDone(app, read.id, runs.find((r) => JSON.parse(r.input).lineNext === read.id)!.id, "接口文档写了重试三次，间隔一分钟。");
    expect((await nextOf(app, a.id, ["done"])).map((n) => n.id)).toEqual([read.id]);
    expect(await all(app.db, "select 1 from notifications where title like '%下一步做完了'")).toHaveLength(0);
    await nextRunDone(app, code.id, runs.find((r) => JSON.parse(r.input).lineNext === code.id)!.id, "重试逻辑改好了，等评审。");
    expect(await one<{ title: string; link: string }>(app.db, "select title, link from notifications where title like '%下一步做完了'")).toMatchObject({ link: `#/work/${a.id}` });
    expect((await nextOf(app, b.id, ["declined"])).map((n) => n.id)).toEqual([budget.id]);
    // The next look reads what the owner said 不用 to.
    await saveContext(app, { kind: "item", itemId: b.id });
    const look = await getRun(app, (await seqFind(await assistDue(app), async (id) => (await getRun(app, id)).input.lineState === b.id))!);
    expect(String(look.input.task)).toContain("给对账任务追加 50 元的预算再跑一遍");
    await expect(() => decideNext(app, budget.id, "declined", "owner")).rejects.toThrow();
    expect((await getAsk(app, ask.id)).status).toBe("answered");

    // 只看不动手: every step waits.
    const c = await upsertItem(app, undefined, { kind: "line", title: "只建议的线" }, "user");
    const ctx = await saveContext(app, { kind: "item", itemId: c.id, knobs: { assist: "suggest" } });
    await submitLineState(app, (await running(app, "agent", { lineState: c.id, listenAssist: ctx.id })).id, { now: "截至今天", next: [{ text: "读变更记录", why: "", refs: [], kind: "read" }] });
    expect((await nextOf(app, c.id)).map((n) => n.status)).toEqual(["open"]);
  });

  it("助手一天自己开始的步数有上限，超出的留着等本人", async () => {
    const app = await fresh();
    const lines = await seqMap(Array.from({ length: 3 }), (_, i) => upsertItem(app, undefined, { kind: "line", title: `线 ${i}` }, "user"));
    for (const l of lines) await submitLineState(app, (await running(app, "agent", { lineState: l.id })).id, { now: "截至今天", next: [0, 1, 2].map((i) => ({ text: `读第 ${i} 份材料`, why: "", refs: [], kind: "read" as const })) });
    const statuses = await seqFlatMap(lines, async (l) => (await nextOf(app, l.id)).map((n) => n.status));
    expect(statuses.filter((x) => x === "doing")).toHaveLength(AUTO_NEXT_PER_DAY);
    expect(statuses.filter((x) => x === "open")).toHaveLength(9 - AUTO_NEXT_PER_DAY);
  });
});

describe("工作线：每晚自己归线", () => {
  it("和已有的线对上的补材料、挂事项；新的不问本人，直接归成暂定的线；没有本人在推的事就不归", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    const loose = await upsertItem(app, undefined, { title: "运费口径" }, "user");
    const other = await upsertItem(app, undefined, { title: "项目 A 的接口" }, "user");
    const closed = await upsertItem(app, undefined, { title: "已经做完的事" }, "user");
    await upsertItem(app, closed.id, { status: "done" }, "user");
    await setParent(app, req.id, line.id);
    const doc = await appendToSource(app, { spaceId: "personal", kind: "doc", uri: "doc:refund", title: "退款设计", lines: ["设计"] });
    await chat(app, other.id, "oc_a");
    const r = await running(app, "work-state");
    const said = await proposeLines(app, r.id, { lines: [
      { name: "退款改造", why: "本人这周在改退款单", goal: "", items: [req.id, loose.id], chats: [], sources: [`src:${doc.id}`] },
      { name: "项目 A 上线", why: "本人周三还在群里催接口联调，接口这件事没做完", goal: "12 月上线", items: [other.id], chats: ["oc_a"], sources: [] },
      { name: "没人推的线", why: "群里有人提过", goal: "", items: [], chats: [], sources: [] },
      { name: "做完的事", why: "上周讨论很多", goal: "", items: [closed.id], chats: [], sources: [] },
    ] });
    expect(said).toContain("就是已有的工作线");
    expect((await getItem(app, loose.id)).parentId).toBe(line.id);
    expect(await one(app.db, "select 1 from item_materials where item_id = ? and kind = 'source' and ref = ?", line.id, doc.id)).toBeTruthy();
    // No card, nothing waiting: the line is there, marked as the assistant's own.
    expect(await listAsks(app, { status: "pending" })).toEqual([]);
    const made = (await one<{ id: string }>(app.db, "select id from items where kind = 'line' and title = '项目 A 上线'"))!;
    expect(await isTentative(app, made.id)).toBe(true);
    expect((await getItem(app, other.id)).parentId).toBe(made.id);
    expect((await getItem(app, made.id)).detail).toBe("12 月上线");
    expect(await itemContext(app, made.id)).toMatchObject({ status: "active", knobs: { reply: "none", assist: "act" } });
    expect((await itemContext(app, made.id))!.chats).toEqual(["oc_a"]);
    expect((await one<{ text: string }>(app.db, "select text from item_events where item_id = ? and text like '我自己归的线%'", made.id))!.text).toContain("本人周三还在群里催接口联调");
    // Nothing of the owner's still open under it: not made.
    expect(await one(app.db, "select 1 from items where kind = 'line' and title in ('没人推的线','做完的事')")).toBeUndefined();
    expect(said.match(/没有归成线/g)).toHaveLength(2);
    // It never asks whether it may end.
    expect(await askLineEnd(app, await getItem(app, made.id), "看起来做完了")).toBeNull();
    await expect(proposeLines(app, (await running(app, "agent")).id, { lines: [{ name: "x", why: "随便归一条" }] })).rejects.toThrow(/近况整理/);
  });

  it("本人留下就是普通的线；解散后事项各自留着，两周内不再归同名的；最多同时留几条暂定的", async () => {
    const app = await fresh();
    const mk = async (name: string) => {
      const i = await upsertItem(app, undefined, { title: `${name}的事` }, "user");
      await proposeLines(app, (await running(app, "work-state")).id, { lines: [{ name, why: "本人这周一直在推这件事", items: [i.id] }] });
      return { item: i, line: await one<{ id: string }>(app.db, "select id from items where kind = 'line' and title = ?", name) };
    };
    const a = await mk("项目 A 上线"), b = await mk("项目 B 迁移");
    await keepLine(app, a.line!.id, "owner");
    expect(await isTentative(app, a.line!.id)).toBe(false);
    await expect(() => dissolveLine(app, a.line!.id, "owner")).rejects.toThrow(/只有我自己归的/);
    await dissolveLine(app, b.line!.id, "owner");
    expect((await getItem(app, b.line!.id)).status).toBe("cancelled");
    expect(await getItem(app, b.item.id)).toMatchObject({ parentId: null, status: "open" });
    expect((await mk("项目 B 迁移")).line!.id).toBe(b.line!.id);
    for (let i = 0; i < TENTATIVE_MAX; i++) await mk(`第 ${i} 条线`);
    expect((await mk("多出来的线")).line).toBeUndefined();
    // One that went still is let go without asking; its items stay.
    const c = (await one<{ id: string }>(app.db, "select id from items where kind = 'line' and title = '第 0 条线'"))!;
    expect(await releaseLine(app, c.id)).toBe(true);
    expect((await getItem(app, c.id)).status).toBe("cancelled");
    expect((await one<{ n: number }>(app.db, "select count(*) n from items where parent_id = ?", c.id))!.n).toBe(0);
  });
});

describe("工作线：接口", () => {
  it("GET /api/work 和 /api/work/:id 的形状；挂上层、下一步、对我没用", async () => {
    const app = await fresh();
    await flow(app);
    const server = await startServer(app, { port: 0, quiet: true }); servers.push(server);
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    const loose = await upsertItem(app, undefined, { title: "买牛奶" }, "user");
    const started = await upsertItem(app, undefined, { title: "项目 A" }, "user");
    await chat(app, line.id, "oc_line");
    expect((await server.inject({ method: "PUT", url: `/api/items/${req.id}/parent`, payload: { parent: line.id } })).statusCode).toBe(200);
    await startFlow(app, req.id, "demo", owner);
    await ownerAction(app, req.id, "code", "done", "本人做完了", "owner");
    await startFlow(app, started.id, "demo", owner);
    const r = await running(app, "agent", { lineState: line.id });
    await submitLineState(app, r.id, { now: "截至今天，编码做完", next: [{ text: "补测试", why: "", refs: [], kind: "code" }] });
    const w = (await server.inject("/api/work")).json();
    expect(Object.keys(w).sort()).toEqual(["ended", "endedMore", "lines", "loose", "pending", "places", "waiting"]);
    expect((await server.inject("/api/pending")).json()).toEqual(w.pending);
    expect(w.waiting.total).toBe(w.pending.length);
    expect(w.lines.map((l: { id: string }) => l.id)).toEqual([line.id, started.id]);
    const l = w.lines[0];
    expect(Object.keys(l).sort()).toEqual(["children", "counts", "dueAt", "id", "kind", "listen", "next", "now", "phase", "phaseSince", "spaceId", "status", "timeline", "title", "watchUntil"]);
    expect(l.now.text).toBe("截至今天，编码做完");
    expect(l.counts.changes).toBeGreaterThan(0);
    expect(l.timeline.at(-1).summary).toContain("「编码」做完");
    expect(l.next.map((n: { text: string }) => n.text)).toEqual(["补测试"]);
    expect(l.children[0]).toMatchObject({ id: req.id, parentId: line.id, flow: { name: "示例交付", current: { id: "test" } } });
    expect(l.children[0].flow.stages.map((s: { state: string }) => s.state)).toEqual(["done", "doing", "pending"]);
    expect(l.listen).toMatchObject({ assist: "act" });
    expect(w.loose.map((i: { id: string }) => i.id)).toEqual([loose.id]);
    expect(Object.keys(w.waiting).sort()).toEqual(["asks", "candidates", "changes", "drafts", "gates", "total"]);
    const d = (await server.inject(`/api/work/${req.id}`)).json();
    expect(Object.keys(d).sort()).toEqual(["ancestors", "can", "chats", "children", "ended", "flow", "item", "listen", "materials", "next", "now", "openUnder", "phase", "phaseSince", "summary", "timeline", "watchUntil", "yielded"]);
    expect(d.ancestors).toEqual([{ id: line.id, title: line.title }]);
    expect(d.flow.current.id).toBe("test");
    const top = (await server.inject(`/api/work/${line.id}`)).json();
    expect(top.chats[0]).toMatchObject({ chatId: "oc_line", total: 1 });
    expect(top.chats[0].perDay).toHaveLength(14);
    expect(top.chats[0].perDay.reduce((a: number, b: number) => a + b, 0)).toBe(1);
    expect(top.materials.length).toBe(1);
    const act = (await server.inject(`/api/work/activities?line=${line.id}`)).json();
    expect(act.days).toHaveLength(30);
    expect(act.items.length).toBe(top.timeline.length);
    const change = top.timeline[0];
    expect((await server.inject({ method: "PUT", url: `/api/item-changes/${change.id}/noise`, payload: { noise: true } })).json()).toEqual({ id: change.id, noise: true });
    expect((await server.inject(`/api/work/${line.id}`)).json().timeline).toHaveLength(top.timeline.length - 1);
    const next = top.next[0];
    const doing = (await server.inject({ method: "PUT", url: `/api/item-next/${next.id}`, payload: { status: "doing" } })).json();
    expect(doing).toMatchObject({ status: "doing" });
    expect((await getRun(app, doing.runId)).lane).toBe(`line-next:${line.id}`);
    expect((await server.inject({ method: "POST", url: `/api/work/${line.id}/refresh` })).json()).toMatchObject({ status: "queued" });
    expect((await server.inject({ method: "PUT", url: `/api/items/${req.id}/parent`, payload: { parent: req.id } })).statusCode).toBe(400);
    // Ids of the person's own items and runs inside the page's text come back with their titles; unknown ones do not.
    await upsertItem(app, line.id, { detail: `先做 ${req.id}，再看运行 ${r.id}；i0mzzzzzzzzzzzzzzzzz 已经没有了` }, "user");
    expect((await server.inject(`/api/work/${line.id}`)).json().refTargets).toEqual({
      [req.id]: { kind: "item", id: req.id, title: "退款单显示运费" },
      [r.id]: { kind: "run", id: r.id, title: "测试" },
    });
    // Owner-only routes.
    await createUser(app, { id: "reader", name: "成员甲" });
    const headers = { authorization: `Bearer ${await createApiToken(app, "reader", "test")}` };
    const memberPending = await server.inject({ url: "/api/pending", headers });
    expect(memberPending.statusCode).toBe(200);
    expect(memberPending.json()).toEqual([]);
    expect((await server.inject({ url: "/api/work", headers })).statusCode).toBe(403);
    expect((await server.inject({ url: `/api/work/${line.id}`, headers })).statusCode).toBe(403);
  });

  it("来源里的事项和运行带上标题（refTargets），认不出的、别人的不给，网页照这个链接", async () => {
    const app = await fresh();
    const server = await startServer(app, { port: 0, quiet: true }); servers.push(server);
    const line = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const req = await upsertItem(app, undefined, { title: "退款单显示运费" }, "user");
    await setParent(app, req.id, line.id);
    await createUser(app, { id: "reader", name: "成员甲" });
    const theirs = await upsertItem(app, undefined, { title: "成员甲的事", userId: "reader" }, "user");
    const checked = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "核对退款金额", input: {} });
    const r = await running(app, "agent", { lineState: line.id });
    await submitLineState(app, r.id, { now: "截至今天，金额口径定了", next: [{ text: "补测试", why: "", refs: [req.id, `run:${checked.id}`, "i0nothere0000000000", theirs.id, "编码阶段"], kind: "test" }] });
    await addChange(app, { itemId: req.id, type: "decision", origin: "owner", summary: "运费按实付退", refs: [`item:${req.id}`, checked.id] });
    await addChange(app, { itemId: req.id, type: "info", origin: "owner", summary: "只有一句话" });

    const d = (await server.inject(`/api/work/${line.id}`)).json();
    expect(d.next[0].refTargets).toEqual({
      [req.id]: { kind: "item", id: req.id, title: "退款单显示运费" },
      [`run:${checked.id}`]: { kind: "run", id: checked.id, title: "核对退款金额" },
    });
    const decided = d.timeline.find((c: { summary: string }) => c.summary === "运费按实付退");
    expect(decided.refTargets).toEqual({ [`item:${req.id}`]: { kind: "item", id: req.id, title: "退款单显示运费" }, [checked.id]: { kind: "run", id: checked.id, title: "核对退款金额" } });
    expect(d.timeline.find((c: { summary: string }) => c.summary === "只有一句话")).not.toHaveProperty("refTargets");
    // The work page's cards and the timeline by day carry the same.
    const w = (await server.inject("/api/work")).json();
    expect(w.lines[0].next[0].refTargets[req.id].title).toBe("退款单显示运费");
    const act = (await server.inject(`/api/work/activities?line=${line.id}`)).json();
    expect(act.items.find((c: { summary: string }) => c.summary === "运费按实付退").refTargets[checked.id].kind).toBe("run");

    // On the web: those link by name; an id nothing answers to, someone else's item and a word stay text.
    const shown = otherRefs(d.next[0].refs, d.next[0].refTargets);
    expect(shown.map((o) => [o.label, o.link])).toEqual([
      ["事项：退款单显示运费", `#/work/${req.id}`],
      ["运行：核对退款金额", `#/runs/${checked.id}`],
      ["i0nothere0000000000", null],
      [theirs.id, null],
      ["编码阶段", null],
    ]);
  });
});
