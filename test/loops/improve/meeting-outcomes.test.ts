import "../../../src/app/module-list.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { rmSync } from "node:fs";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { appendToSource, upsertSource } from "../../../src/context/sources/store.ts";
import { getItem, upsertItem } from "../../../src/context/items/store.ts";
import { addMaterials } from "../../../src/context/items/work/materials.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { answerAsk, createAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { meetingLinks, outcomesTask } from "../../../src/loops/improve/meeting-outcomes.ts";
import { resetMeetingsForTests, tickMeetings } from "../../../src/adapters/channels/lark/lark-meetings.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { minutesSeen } from "../../../src/adapters/channels/lark/lark-personal.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(async () => {
  setDecisionFetchForTests(null);
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

async function setup() {
  const app = await testApp(); apps.push(app);
  const line = await upsertItem(app, undefined, { title: "示例商城退款改造", kind: "line", dueAt: "2026-12-10" }, "user");
  const chat = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款群", lines: ["小王：下午开会"], meta: { chatId: "oc_refund" } });
  await addMaterials(app, line.id, [{ kind: "source", ref: chat.id }], "owner", "user");
  const record = await upsertSource(app, { spaceId: "personal", kind: "meeting", uri: "meeting:m_demo", title: "退款评审会", text: "# 退款评审会\n小王：运费跟着商品一起退，就这么定\n小李：我周三前把接口文档发出来\n小张：部分发货要不要拆单退，还没想好\n本人：上线改到 12 月 15 日" });
  const at = new Date().toISOString();
  await run(app.db, "insert into lark_meetings(meeting_id,topic,status,started_at,updated_at,chat_id,source_id,space_id) values('m_demo','退款评审会','ended',?,?,'oc_refund',?,'personal')", at, at, record.id);
  const summaryRun = () => createRun(app, { userId: "owner", kind: "agent", title: "会后", input: { meetingId: "m_demo", task: "整理" }, notBefore: new Date(Date.now() + 3600_000).toISOString() });
  const ctx = (runId: string, spaces: string[] | null = null) => ({ app, runId, spaceId: "personal", spaces, tools: null, actor: "agent" as const, userId: "owner" });
  const src = (l: number) => `src:${record.id}#L${l}`;
  const outcomes = (itemId: string) => ({
    item_id: itemId,
    decisions: [{ who: "小王", what: "运费跟着商品一起退", refs: [src(2)] }],
    todos: [{ who: "小李", what: "发接口文档", due: "2026-12-02", refs: [src(3)] }],
    open_questions: [{ what: "部分发货要不要拆单退", refs: [src(4)] }],
  });
  return { app, line, record, summaryRun, ctx, src, outcomes };
}
function judge(app: App, choice: string | null, p: number) {
  app.config.ai.providers = [{ id: "demo", kind: "typesafe" }] as never;
  Object.assign(app.config.ai.decision, { provider: "demo", model: "first" });
  setKey(app.home, "demo", "test-key");
  const calls: { state: Record<string, string> }[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    calls.push(JSON.parse(String(init!.body)));
    return choice ? Response.json({ answers: { q: { type: "choice", choice, probabilities: { [choice]: p } } } }) : Response.json({}, { status: 500 });
  });
  return calls;
}
const changes = (app: App, itemId: string) => all<{ type: string; summary: string; due: string | null; origin: string; refs: string }>(app.db, "select type, summary, due, origin, refs from item_changes where item_id = ? order by type", itemId);

describe("会议结束后，把决定结构化地写到关联的事项", () => {
  it.each([
    { extra: "短补充", archived: false, count: 0, watch: false, off: false },
    { extra: "新增的验收决定".repeat(36), archived: false, count: 0, watch: true, off: true },
    { extra: "新增的验收决定".repeat(36), archived: false, count: 1, watch: false, off: true },
    { extra: "新增的验收决定".repeat(36), archived: false, count: 1, watch: true, off: false },
    { extra: "新增的验收决定".repeat(36), archived: false, count: 1 },
    { extra: "新增的验收决定".repeat(36), archived: true, count: 1 },
  ])("妙记补入同一材料，只在新增正文够长时排一次结果整理 ($archived, $count)", async ({ extra, archived, count, watch, off }) => {
    const { app } = await setup();
    const heard = "会中已经听到的讨论".repeat(35);
    const at = new Date().toISOString();
    const plan = { record: true, spec: "assistant", ruleName: "评审会", ruleId: "rule", ...(watch ? { contextId: "ctx_demo" } : {}) };
    await run(app.db, "update lark_meetings set plan=?, ended_at=? where meeting_id='m_demo'", JSON.stringify(plan), at);
    await run(app.db, "insert into lark_meeting_lines(meeting_id,key,seq,at_ms,kind,speaker,text) values('m_demo','a',1,?,'transcript','小王',?)", Date.now(), heard);
    if (archived) {
      await upsertSource(app, { spaceId: "personal", kind: "meeting", uri: "lark:minutes:demo", title: "妙记", text: `# 会议\n\n${heard}\n${extra}` });
      await minutesSeen(app, "demo", true);
    }
    let fetched = 0;
    setLarkCliForTests(async args => {
      if (args[0] === "vc") return { data: { minute_token: "demo" } };
      fetched++;
      return { data: { minutes: [{ artifacts: { summary: `${heard}\n${extra}` } }] } };
    });
    try {
      if (off) syncModules({ modules: { disabled: ["intake"] } });
      for (let i = 0; i < 2; i++) { resetMeetingsForTests(); await tickMeetings(app); }
      expect(fetched).toBe(archived ? 0 : 1);
      expect((await one<{ text: string }>(app.db, "select text from sources where uri='lark:meeting:m_demo'"))?.text).toContain(extra);
      const queued = await all<{ input: string }>(app.db, "select input from runs where lane='meeting:m_demo' and kind='agent'");
      expect(queued).toHaveLength(count);
      if (queued.length) expect(!!JSON.parse(queued[0].input).intakeWatch).toBe(!!watch);
      if (count) expect(JSON.parse(queued[0].input)).toMatchObject({ silent: true, meetingId: "m_demo", task: expect.stringContaining("meeting_outcomes") });
    } finally {
      setLarkCliForTests(null);
      syncModules({});
      resetMeetingsForTests();
    }
  });

  it("有确认关联的会议写出决定、待办、待定问题，能回到材料；同一场会再交不重复", async () => {
    const t = await setup();
    expect((await meetingLinks(t.app, "m_demo", "owner")).confirmed.map((c) => [c.item.id, c.why])).toEqual([[t.line.id, "会议所在的群挂在这件事上"]]);
    expect(await outcomesTask(t.app, "m_demo", "owner")).toContain(`${t.line.id}「示例商城退款改造」`);
    const r = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(t.line.id));
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("新记 3 条");
    const rows = await changes(t.app, t.line.id);
    expect(rows.map((c) => [c.type, c.summary, c.origin])).toEqual([["decision", "小王：运费跟着商品一起退", "meeting"], ["question", "部分发货要不要拆单退", "meeting"], ["todo", "小李：发接口文档", "meeting"]]);
    expect(rows.find((c) => c.type === "todo")!.due).toBe("2026-12-02");
    expect(JSON.parse(rows[0].refs)).toEqual([t.src(2)]);
    // The item's own deadline is untouched by a to-do's date.
    expect((await getItem(t.app, t.line.id)).dueAt).toBe("2026-12-10");
    // Handled again (a second summary run): nothing new.
    const again = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(t.line.id));
    expect(again.text).toContain("新记 0 条");
    expect(await changes(t.app, t.line.id)).toHaveLength(3);
  });

  it.each([["record", 0.9, 3], ["record", 0.5, 0], ["skip", 0.9, 0], [null, 0, 0]] as const)("没确认关联的由决策模型定记不记，都不问本人（%s %s）", async (choice, p, count) => {
    const t = await setup();
    const other = await upsertItem(t.app, undefined, { title: "退款接口文档：运费跟着商品一起退，周三前发出来" }, "user");
    const calls = judge(t.app, choice, p);
    const r = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(other.id));
    expect(r.isError, r.text).toBe(false);
    expect(await changes(t.app, other.id)).toHaveLength(count);
    expect(calls[0].state).toMatchObject({ 会议: "退款评审会", 关联的依据: expect.stringContaining("看着像"), 会上的结果: expect.stringContaining("小李：发接口文档") });
    expect(await listAsks(t.app, { status: "pending" })).toHaveLength(0);
  });

  it("已确认关联的，只有判断说不是这件事才不记；没配决策模型时照记，没确认的不记", async () => {
    for (const [choice, p, count] of [["skip", 0.9, 0], ["record", 0.5, 3], [null, 0, 3]] as const) {
      const t = await setup();
      judge(t.app, choice, p);
      await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(t.line.id));
      expect(await changes(t.app, t.line.id), String(choice)).toHaveLength(count);
    }
    const t = await setup();
    const other = await upsertItem(t.app, undefined, { title: "退款接口文档：运费跟着商品一起退，周三前发出来" }, "user");
    expect((await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(other.id))).text).toContain("留在会议纪要里");
    expect(await changes(t.app, other.id)).toHaveLength(0);
    expect(await listAsks(t.app, { status: "pending" })).toHaveLength(0);
  });

  it("任务没列出的事项不交，也不问本人", async () => {
    const t = await setup();
    const far = await upsertItem(t.app, undefined, { title: "季度团建报名" }, "user");
    const r = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(far.id));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("不在任务列出的事项里");
    expect((await listAsks(t.app, { status: "pending" })).filter((a) => a.handler === "meeting-outcomes")).toHaveLength(0);
  });

  it("改成不问之前发出去的卡仍能回答：同意就记并挂上会议记录，说不用以后也不记", async () => {
    const t = await setup();
    const other = await upsertItem(t.app, undefined, { title: "退款接口文档：运费跟着商品一起退，周三前发出来" }, "user");
    const card = async () => createAsk(t.app, { runId: (await t.summaryRun()).id, userId: "owner", allowText: false, question: "记进去吗？", options: [{ label: "有关，记进去" }, { label: "不用" }],
      context: { handler: "meeting-outcomes", meetingId: "m_demo", itemId: other.id, outcomes: t.outcomes(other.id), choice: { kind: "meeting-item", target: `m_demo>${other.id}` } } });
    await answerAsk(t.app, (await card()).id, { choice: 1, by: "owner" });
    judge(t.app, "record", 0.9);
    expect((await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", t.outcomes(other.id))).text).toContain("不记到它上面");
    expect(await changes(t.app, other.id)).toHaveLength(0);
    await answerAsk(t.app, (await card()).id, { choice: 0, by: "owner" });
    expect(await changes(t.app, other.id)).toHaveLength(3);
    expect(await one(t.app.db, "select 1 from item_materials where item_id = ? and kind = 'source' and ref = ?", other.id, t.record.id)).toBeTruthy();
    expect((await meetingLinks(t.app, "m_demo", "owner")).confirmed.map((c) => c.item.id)).toContain(other.id);
  });

  it("别的空间的事项写不进去；引用要是这场会的记录；会中旁听不交", async () => {
    const t = await setup();
    await createSpace(t.app, { id: "other", name: "别的项目" });
    const elsewhere = await upsertItem(t.app, undefined, { title: "别的项目的事", spaceId: "other" }, "user");
    const denied = await callTool(t.ctx((await t.summaryRun()).id, ["personal"]), "meeting_outcomes", t.outcomes(elsewhere.id));
    expect(denied.isError).toBe(true);
    expect(await changes(t.app, elsewhere.id)).toHaveLength(0);
    const chat = (await one<{ id: string }>(t.app.db, "select id from sources where uri = 'lark:oc_refund'"))!;
    const wrong = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", { item_id: t.line.id, decisions: [{ what: "随便", refs: [`src:${chat.id}#L1`] }] });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("会议的记录");
    const window = await createRun(t.app, { userId: "owner", kind: "agent", title: "旁听", input: { meetingId: "m_demo", meetingWindow: true }, notBefore: new Date(Date.now() + 3600_000).toISOString() });
    expect((await callTool(t.ctx(window.id), "meeting_outcomes", t.outcomes(t.line.id))).isError).toBe(true);
  });

  it("会议交来的改期直接更新并通知一次", async () => {
    const t = await setup();
    const proposal = { item_id: t.line.id, deadline: { due: "2026-12-15", summary: "小王说上线改到 12 月 15 日", refs: [t.src(5)] } };
    const r = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", proposal);
    expect(r.text).toContain("截止时间改成了 2026-12-15");
    await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", proposal);
    expect((await getItem(t.app, t.line.id)).dueAt).toBe("2026-12-15");
    expect((await listAsks(t.app, { status: "pending" })).some(a => a.handler === "meeting-deadline")).toBe(false);
    const notices = await all<{ body: string }>(t.app.db, "select body from notifications where title like '%截止时间变了'");
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toContain("2026-12-10 → 2026-12-15");
    expect(notices[0].body).toContain(t.src(5));
  });

  it("迟到的旧会议结论不能覆盖后来已确认的期限，也不制造一次改期通知", async () => {
    const t = await setup();
    await upsertItem(t.app, t.line.id, { dueAt: "2026-12-18" }, "user");
    const input = { item_id: t.line.id, deadline: { due: "2026-12-11", summary: "补录了上次会议的日期", refs: [t.src(5)] } };
    const r = await callTool(t.ctx((await t.summaryRun()).id), "meeting_outcomes", input);
    expect(r.text).not.toContain("截止时间改成了");
    expect((await getItem(t.app, t.line.id)).dueAt).toBe("2026-12-18");
    expect(await one(t.app.db, "select status from item_changes where item_id=? and type='deadline'", t.line.id)).toMatchObject({ status: "dismissed" });
    expect(await all(t.app.db, "select id from notifications where title like '%截止时间变了'")).toHaveLength(0);
  });

  it("已经发出的会议改期卡仍能回答", async () => {
    const t = await setup();
    const id = (await t.summaryRun()).id;
    const ask = await createAsk(t.app, { runId: id, userId: "owner", question: "会议改期吗？", options: [{ label: "改成这个时间" }, { label: "不改" }],
      context: { handler: "meeting-deadline", itemId: t.line.id, changeId: "ic_old", due: "2026-12-15" } });
    const at = new Date().toISOString();
    await run(t.app.db, `insert into item_changes(id,item_id,at,type,summary,refs,run_id,status,ask_id,updated_at,due,origin)
      values('ic_old',?,?,'deadline','小王提出改期',?,?,'asked',?,?,'2026-12-15','meeting')`, t.line.id, at, JSON.stringify([t.src(5)]), id, ask.id, at);
    await answerAsk(t.app, ask.id, { choice: 0, by: "owner" });
    expect((await getItem(t.app, t.line.id)).dueAt).toBe("2026-12-15");
  });
});
