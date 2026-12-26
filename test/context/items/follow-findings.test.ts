import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { appendToSource, upsertSource } from "../../../src/context/sources/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { addMaterials } from "../../../src/context/items/work/materials.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { __testHandlers, addRunEvent, createRun, getRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import "../../../src/kernel/agent/jobs.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../src/loops/flows/engine.ts";
import { finishFollow, followContexts, followView, itemsFollowing, noteItemChange } from "../../../src/loops/flows/follow/index.ts";
import { FINDINGS_CURSOR } from "../../../src/loops/flows/follow/findings.ts";
import { retractFindingAs } from "../../../src/context/sources/findings.ts";
import { ingestChatContext } from "../../../src/context/sources/intake/ingest-context.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { setItemListening } from "../../../src/loops/intake/listen-items.ts";
import { testApp, testHome } from "../../helpers.ts";
import { openBatch } from "../sources/import/results/opened.ts";

const apps: App[] = [];
const MIN = 60_000;
const tick = () => new Promise((r) => setTimeout(r, 3));
afterEach(async () => {
  vi.restoreAllMocks(); setDecisionFetchForTests(null); resetDecisionCooldownForTests();
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

/** An item in a flow that follows the 退款改造群 chat, and a decision model that would call every batch unrelated. */
async function setup() {
  // 未装载技能的精读仍把整理结果交给独立跟进。这组用例验证这条路径。
  const app = await testApp(await testHome({ context: { disabled: ["skills"] } })); apps.push(app);
  // 这里一批接一批地看；攒到一起的间隔在 loops/flows/follow/pace.test.ts 里测。
  app.config.flows.follow.gapMinutes = 0;
  const item = await upsertItem(app, undefined, { title: "示例商城退款改造", detail: "部分发货的订单也能退款" }, "user");
  const src = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", lines: ["原来的需求"], meta: { chatId: "oc_refund" } });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,content,create_ms) values('history','oc_refund',?,1,'原来的需求',?)", src.id, Date.now() - 3600_000);
  await addMaterials(app, item.id, [{ kind: "source", ref: src.id }], "owner");
  await saveFlow(app, YAML.stringify({ id: "demo", name: "示例交付", stages: [{ id: "code", name: "编码", by: "wait" }, { id: "end", name: "结束", by: "wait" }] }), "owner");
  await startFlow(app, item.id, "demo", { actor: "owner", userId: "owner" });
  // Any call to the decision model would answer “unrelated”: a batch that still runs was not screened.
  const screened: unknown[] = [];
  app.config.ai.providers = [{ id: "decision", name: "决策", kind: "openai", backends: [] }];
  app.config.ai.decision.provider = "decision"; app.config.ai.decision.model = "decision-model";
  setKey(app.home, "decision", "example-key");
  setDecisionFetchForTests(async (_url, init) => { screened.push(init?.body); return Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.02 }] }); });
  let line = 1;
  const say = async (content: string, opts: { kind?: string; ageMinutes?: number } = {}) => {
    line++;
    await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", lines: [content] });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,sender_id,content,create_ms) values(?,?,?,?,?,?,?,?,?)",
      `msg_${line}`, "oc_refund", src.id, line, opts.kind ?? "user", opts.kind === "owner" ? "本人" : "小王", opts.kind === "owner" ? null : "ou_wang", content, Date.now() - (opts.ageMinutes ?? 0) * MIN);
    return line;
  };
  /** An ingest run of these sources, queued (it has the lines and has not read them). */
  const queueIngest = (sourceIds = [src.id], starts?: Record<string, number>) =>
    createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理新材料", notBefore: new Date(Date.now() + 86400_000).toISOString(), input: { sourceIds, sourceStarts: starts ?? { [src.id]: 2 } } });
  /** The ingest run goes through its handler; the agent hands in these findings. */
  const digest = async (r: Awaited<ReturnType<typeof queueIngest>>, findings: Record<string, unknown>[]) => {
    await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), r.id);
    vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, input) => {
      await openBatch(app, input.runId!);
      const ctx: ToolContext = { app, runId: input.runId!, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" };
      if (findings.length) { const out = await callTool(ctx, "record_findings", { findings }); expect(out.isError, out.text).toBe(false); }
      return { text: "记了整理结果", profileId: "fake", ai: { profile: "fake" } } as unknown as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("ingest")!({ app, run: await getRun(app, r.id), signal: new AbortController().signal, event() {}, output() {} } as never);
    await run(app.db, "update runs set status='done',finished_at=? where id=?", new Date().toISOString(), r.id);
    await tick();
    return all<{ id: string; summary: string; refs: string }>(app.db, "select id,summary,refs from source_findings where run_id=? order by created_at,id", r.id);
  };
  const ref = (from: number, to = from) => `src:${src.id}#L${from}-L${to}`;
  const batches = () => listRuns(app, { kind: "item-follow" });
  const patrol = (minutes = 21) => followContexts(app, new Date(Date.now() + minutes * MIN));
  const finish = async (id: string) => {
    await run(app.db, "update runs set status='running' where id=?", id);
    await finishFollow(app, await getRun(app, id));
    await run(app.db, "update runs set status='done' where id=?", id);
  };
  return { app, item, src, say, queueIngest, digest, ref, batches, patrol, finish, screened };
}

describe("事项跟进读整理结果", () => {
  it("整理读过的群消息：任务里是整理结果和引用，没有整批原始行，也不再预筛", async () => {
    const t = await setup();
    const lines = await seqMap(["退款单要显示运费", "小林说运费按件分摊", "周五前联调完", "午饭去哪吃", "部分发货的运费也退"], (c) => t.say(c));
    const [found] = [await t.digest(await t.queueIngest(), [
      { kind: "decision", summary: "小王确认部分发货的运费也退", refs: [t.ref(lines[4])], item_id: t.item.id, topic: "运费", people: [{ id: "ou_wang", role: "decider" }] },
      { kind: "deadline", summary: "约定周五前联调完", refs: [t.ref(lines[1], lines[2])], item_id: t.item.id },
      { kind: "info", summary: "午饭闲聊", refs: [t.ref(lines[3])] },
    ])];
    await t.patrol();
    expect(await t.batches()).toHaveLength(1);
    const r = (await t.batches())[0], task = String(r.input.task);
    expect(task).toContain("## 整理结果");
    expect(task).toContain(`${found.find((f) => f.summary.includes("运费也退"))!.id} [decision 决定] 小王确认部分发货的运费也退`);
    expect(task).toContain(t.ref(lines[4]));
    expect(task).toContain("话题「运费」");
    expect(task).toContain("小王（拍板）");
    expect(task).toContain("约定周五前联调完");
    // Not the lines again, not the finding about something else, and nothing for the decision model.
    expect(task).not.toContain("## 新内容");
    for (const text of ["退款单要显示运费", "午饭去哪吃", "午饭闲聊", `[src:${t.src.id}#L`]) expect(task).not.toContain(text);
    expect(t.screened).toHaveLength(0);
    expect(await all(t.app.db, "select 1 from decisions")).toHaveLength(0);
    // The lines 整理 read are behind the cursor already; the findings move it on when the batch is done.
    expect((await followView(t.app, t.item.id))[0]).toMatchObject({ line: lines[4], pending: 0 });

    await run(t.app.db, "update runs set status='running' where id=?", r.id);
    // A change cites the source's lines: a finding's lines, or lines around them this run read.
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "decision", summary: "小王确认部分发货的运费也退", refs: [t.ref(lines[4])] });
    await expect(() => noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "退款单显示运费", refs: [t.ref(lines[0])] })).rejects.toThrow("read_source");
    await expect(() => noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "旧需求", refs: [`src:${t.src.id}#L1`] })).rejects.toThrow("read_source");
    await addRunEvent(t.app, r.id, "source-read", { source: t.src.id, from: lines[0], to: lines[1] });
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "退款单显示运费", refs: [t.ref(lines[0])] });
    const other = await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:other", title: "另一份", text: "内容" });
    await expect(() => noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "别处", refs: [`src:${other.id}#L1`] })).rejects.toThrow("这一批");
    await t.finish(r.id);
    expect(await one(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.runId')=?", r.id)).toEqual({ outcome: "记了 2 条变化，问了本人 0 条" });
    // Nothing new: no batch.
    await t.patrol(45);
    expect(await t.batches()).toHaveLength(1);
  });

  it("本人在群里说的话经整理结果引用，仍算本人拍板", async () => {
    const t = await setup();
    const said = await t.say("帮我把部分发货的运费也退了", { kind: "owner" });
    await t.digest(await t.queueIngest(), [{ kind: "decision", summary: "本人要求运费也退", refs: [t.ref(said)], item_id: t.item.id }]);
    await t.patrol();
    const r = (await t.batches())[0];
    await run(t.app.db, "update runs set status='running' where id=?", r.id);
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "本人要求运费也退", stages: ["code"], refs: [t.ref(said)], decided: true });
    await t.finish(r.id);
    expect(await all<{ status: string }>(t.app.db, "select status from item_changes where run_id=?", r.id)).toEqual([{ status: "merged" }]);
  });

  it("整理没读的材料按原始行给出，和整理结果分两节；只有原始行时照旧预筛", async () => {
    const t = await setup();
    // omem's own conversation is never digested: its turns come as lines.
    const c = await createThread(t.app, { userId: "owner", spaceId: "personal", channel: "web" });
    await addMessage(t.app, c.id, "user", "开始");
    await addMaterials(t.app, t.item.id, [{ kind: "conversation", ref: c.id }], "owner");
    await followContexts(t.app);
    await addMessage(t.app, c.id, "user", "本人决定退款单也显示运费");
    const said = await t.say("部分发货的运费也退");
    await t.digest(await t.queueIngest(), [{ kind: "decision", summary: "小王确认运费也退", refs: [t.ref(said)], item_id: t.item.id }]);
    await t.patrol();
    const task = String((await t.batches())[0].input.task);
    expect(task.indexOf("## 整理结果")).toBeGreaterThan(0);
    expect(task.indexOf("## 新内容（整理没有读的材料行")).toBeGreaterThan(task.indexOf("## 整理结果"));
    expect(task).toContain("本人决定退款单也显示运费");
    expect(task).toContain("小王确认运费也退");
    expect(task).not.toContain("（user）：部分发货的运费也退");
    expect(t.screened).toHaveLength(0);
    await t.finish((await t.batches())[0].id);

    // Only lines nobody digested (a conversation turn): screened first, as before.
    await addMessage(t.app, c.id, "user", "中午吃什么");
    await t.patrol(45);
    expect(t.screened).toHaveLength(1);
    expect(await t.batches()).toHaveLength(1);
    expect(await one(t.app.db, "select outcome from flow_signals where outcome='看过，无关'")).toBeTruthy();
  });

  it("没有整理运行的群（只存不整理）照旧读原始行", async () => {
    const t = await setup();
    await t.say("小王提出优惠券也要退");
    await t.patrol();
    // The decision model would call it unrelated: screened, read, put aside.
    expect(t.screened).toHaveLength(1);
    expect(await t.batches()).toHaveLength(0);
    setDecisionFetchForTests(async () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }] }));
    resetDecisionCooldownForTests();
    await t.say("小王又提了一次优惠券");
    await t.patrol(45);
    expect(String((await t.batches())[0].input.task)).toContain("（user）：小王又提了一次优惠券");
  });

  it("整理还没读完就等它；整理晚到时读整理结果，等太久才读原始行", async () => {
    const t = await setup();
    const said = await t.say("部分发货的运费也退");
    const late = await t.queueIngest();
    await t.patrol();
    expect(await t.batches()).toHaveLength(0);
    expect(t.screened).toHaveLength(0);
    expect((await followView(t.app, t.item.id))[0]).toMatchObject({ pending: 1 });
    await t.digest(late, [{ kind: "decision", summary: "小王确认运费也退", refs: [t.ref(said)], item_id: t.item.id }]);
    await t.patrol();
    const task = String((await t.batches())[0].input.task);
    expect(task).toContain("小王确认运费也退");
    expect(task).not.toContain("## 新内容");
    await t.finish((await t.batches())[0].id);

    // An ingest run that does not get to these lines within the hour: the lines are read as they are, and the task says why.
    setDecisionFetchForTests(async () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }] }));
    await t.say("退款单上也要显示运费");
    await t.queueIngest(undefined, { [t.src.id]: 3 });
    await t.patrol(50);
    expect(await t.batches()).toHaveLength(1);
    await t.patrol(61);
    expect(await t.batches()).toHaveLength(2);
    const fallback = String((await t.batches()).find((r) => String(r.input.task).includes("退款单上也要显示运费"))!.input.task);
    expect(fallback).toContain("《退款改造群》的整理等了 60 分钟还没读完，这里按原始行给出");
    expect(fallback).toContain("（user）：退款单上也要显示运费");
  });

  it("文档：整理读过这一版就不再给新行，等它读时不抢先读", async () => {
    const t = await setup();
    const doc = await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:plan", title: "退款方案", text: "退商品款" });
    await addMaterials(t.app, t.item.id, [{ kind: "source", ref: doc.id }], "owner");
    await followContexts(t.app);
    await run(t.app.db, "update sources set text=?,updated_at=? where id=?", "退商品款\n部分发货的运费也退", new Date(Date.now() + 1000).toISOString(), doc.id);
    const r = await t.queueIngest([doc.id], { [doc.id]: 1 });
    await t.patrol();
    expect(await t.batches()).toHaveLength(0);
    await t.digest(r, [{ kind: "decision", summary: "方案写明运费也退", refs: [`src:${doc.id}#L2-L2`], item_id: t.item.id }]);
    await t.patrol();
    const task = String((await t.batches())[0].input.task);
    expect(task).toContain("方案写明运费也退");
    expect(task).not.toContain("部分发货的运费也退");
    expect((await followView(t.app, t.item.id)).find((f) => f.sourceId === doc.id)).toMatchObject({ pending: 0 });
  });

  it("标有误或被本次跟进修订的整理结果不再进入后续批次", async () => {
    const t = await setup();
    const a = await t.say("部分发货的运费也退"), b = await t.say("优惠券也退");
    const [fa, fb] = await t.digest(await t.queueIngest(), [
      { kind: "decision", summary: "小王确认运费也退", refs: [t.ref(a)], item_id: t.item.id },
      { kind: "decision", summary: "小王确认优惠券也退", refs: [t.ref(b)], item_id: t.item.id },
    ]);
    // Marked wrong before anyone read it: never handed on.
    await retractFindingAs(t.app, fb.id, "owner", "小王只是在问，没有确认");
    await tick();
    await t.patrol();
    const r = (await t.batches())[0], first = String(r.input.task);
    expect(first).toContain(fa.id);
    expect(first).not.toContain(fb.id);
    expect(first).not.toContain("优惠券");
    // The follow-up reads the line and corrects the finding: its own correction does not come back to it.
    await run(t.app.db, "update runs set status='running' where id=?", r.id);
    const ctx: ToolContext = { app: t.app, runId: r.id, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", userId: "owner", role: "item-follow" };
    expect((await callTool(ctx, "revise_source_finding", { finding_id: fa.id, kind: "ask", reason: "没读材料" })).text).toContain("read_source");
    await addRunEvent(t.app, r.id, "source-read", { source: t.src.id, from: a, to: a });
    const revised = await callTool(ctx, "revise_source_finding", { finding_id: fa.id, kind: "ask", summary: "小王问运费要不要也退", reason: "原话是问句，还没定" });
    expect(revised.isError, revised.text).toBe(false);
    await t.finish(r.id);
    const c = await t.say("小王说周五前联调完");
    await t.digest(await t.queueIngest(undefined, { [t.src.id]: c }), [{ kind: "deadline", summary: "约定周五前联调完", refs: [t.ref(c)], item_id: t.item.id }]);
    await t.patrol(45);
    expect(await t.batches()).toHaveLength(2);
    const second = String((await t.batches()).find((x) => x.id !== r.id)!.input.task);
    expect(second).toContain("约定周五前联调完");
    for (const gone of [fa.id, fb.id, "小王问运费要不要也退", "小王确认运费也退"]) expect(second).not.toContain(gone);
  });

  it("整理结果的游标不重不漏：同一毫秒的多条分两批也各给一次", async () => {
    const t = await setup();
    t.app.config.flows.follow.maxMessages = 1;
    const said = await t.say("部分发货的运费也退");
    const at = new Date(Date.now() - 2 * MIN).toISOString();
    // Beyond one batch, all written in the same millisecond (ids out of insertion order).
    const ids = Array.from({ length: 61 }, (_, i) => `sf_same_${String((i * 37) % 61).padStart(2, "0")}`);
    for (const id of ids)
      await run(t.app.db, `insert into source_findings(id,source_id,chat_id,kind,item_id,summary,refs,people,"by",created_at,updated_at) values(?,?,?,?,?,?,?,'[]','ingest',?,?)`,
        id, t.src.id, "oc_refund", "progress", t.item.id, `进展 ${id}`, JSON.stringify([t.ref(said)]), at, at);
    await run(t.app.db, "update item_follow_cursors set source_updated_at=? where item_id=? and source_id=?", new Date(Date.now() - 5 * MIN).toISOString(), t.item.id, FINDINGS_CURSOR);
    // The chat line itself is not 整理's here: put it behind the cursor so only findings make the batches.
    await run(t.app.db, "update item_follow_cursors set line=? where item_id=? and source_id=?", said, t.item.id, t.src.id);
    await t.patrol();
    const first = (await t.batches())[0], firstIds = (first.input.batch as { findings: { ids: string[] } }).findings.ids;
    expect(firstIds).toHaveLength(60);
    await t.finish(first.id);
    await t.patrol(45);
    const second = (await t.batches()).find((r) => r.id !== first.id)!, secondIds = (second.input.batch as { findings: { ids: string[] } }).findings.ids;
    expect([...firstIds, ...secondIds].sort()).toEqual([...ids].sort());
    expect(secondIds).toHaveLength(1);
    await t.finish(second.id);
    await t.patrol(90);
    expect(await t.batches()).toHaveLength(2);
  });

  it("整理的任务里列出正在跟进这份文档或这个群的事项", async () => {
    const t = await setup();
    const doc = await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:plan", title: "退款方案", text: "退商品款" });
    await addMaterials(t.app, t.item.id, [{ kind: "source", ref: doc.id }], "owner");
    expect(await itemsFollowing(t.app, doc.id, "owner")).toEqual([{ id: t.item.id, title: "示例商城退款改造" }]);
    expect(await ingestChatContext(t.app, [doc.id], {}, { userId: "owner", scope: null })).toContain(`${t.item.id}「示例商城退款改造」`);
    // A chat added to an item's 关注 by hand.
    const watched = await upsertItem(t.app, undefined, { title: "退款对账" }, "user");
    const context = (await setItemListening(t.app, watched.id, true))!;
    const other = await appendToSource(t.app, { spaceId: "personal", kind: "chat", uri: "lark:oc_check", title: "对账群", lines: ["对账"], meta: { chatId: "oc_check" } });
    expect(await itemsFollowing(t.app, other.id, "owner")).toEqual([]);
    await saveContext(t.app, { id: context.id, kind: "item", added: ["oc_check"], dropped: [] });
    expect(await itemsFollowing(t.app, other.id, "owner")).toEqual([{ id: watched.id, title: "退款对账" }]);
    expect(await ingestChatContext(t.app, [other.id], { [other.id]: 1 }, { userId: "owner", scope: null })).toContain(watched.id);
    // Someone else's run does not see the owner's items.
    expect(await itemsFollowing(t.app, doc.id, "member-x")).toEqual([]);
  });
});
