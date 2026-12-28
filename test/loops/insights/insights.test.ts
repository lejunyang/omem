import { afterEach, expect, it, vi } from "vitest";
import * as users from "../../../src/core/users.ts";
import * as permissions from "../../../src/kernel/identity/permissions.ts";
import { rmSync } from "node:fs";
import { runKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import { moduleList } from "../../../src/app/module-list.ts";
import { all, run, exec } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { sceneOf, scenes, sceneTable } from "../../../src/loops/insights/scenes.ts";
import { clearInsightsCache, readAhead, DAILY_SQL, exportInsights, insightRecords, insights, normalizeFilters, type Filters } from "../../../src/loops/insights/insights.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";
import { upsertItem } from "../../../src/context/items/store.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const a of apps.splice(0)) { a.db.close(); rmSync(a.home, { recursive: true, force: true }); } });
async function setup() { const a = await testApp(); a.config.timezone = "Asia/Tokyo"; apps.push(a); return a; }
const filters: Filters = { from: "2026-11-01", to: "2026-11-15" };
let n = 0;
async function seed(a: Awaited<ReturnType<typeof setup>>, kind = "ask", opts: { id?: string; at?: string; user?: string; space?: string; by?: string; via?: string; status?: string; seconds?: number; input?: object; output?: object; quiet?: boolean; place?: string; ai?: object; roles?: string } = {}) {
  const id = opts.id ?? `insight-${++n}`, at = opts.at ?? "2026-11-05T02:00:00.000Z";
  await run(a.db, `insert into runs(id,kind,created_at,started_at,finished_at,status,space_id,user_id,trigger_by,trigger,input,output,quiet,ai,roles) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, kind, at, at, new Date(Date.parse(at) + (opts.seconds ?? 60) * 1000).toISOString(), opts.status ?? "done", opts.space ?? "personal", opts.user ?? null, opts.by ?? null,
    JSON.stringify({ via: opts.via ?? (kind === "guest" ? "guest" : "chat"), where: opts.place ?? "示例会话", by: opts.by ? { key: opts.by, name: "示例身份" } : undefined }), JSON.stringify(opts.input ?? {}), JSON.stringify(opts.output ?? {}), opts.quiet ? 1 : 0, JSON.stringify(opts.ai ?? { profile: "test-backend", model: "model-a" }), opts.roles ?? null);
  clearInsightsCache(a); return id;
}
async function report(a: Awaited<ReturnType<typeof setup>>, f: Filters = {}, viewer = "owner") { return insights(a, viewer, { ...filters, ...f }); }
async function metric(a: Awaited<ReturnType<typeof setup>>, key: string, f: Filters = {}, viewer = "owner") { const r = await report(a, f, viewer); expect(r.sections.filter(s => s.error)).toEqual([]); return r.sections.flatMap(s => s.metrics).find(m => m.key === key)!; }
async function sample(a: Awaited<ReturnType<typeof setup>>, id: string, decision: string | null = null, delay?: number, handle?: string) {
  await run(a.db, `insert into reply_samples(id,user_id,handle_run,channel,chat_id,chat_kind,ask,last_ms,created_at,decision,owner_reply_at) values(?,'owner',?,?,?,?,?,?,?,?,?)`, id, handle ?? null, "lark", "chat-a", "group", "不应返回的本人问题正文", Date.parse("2026-11-05T02:00:00Z"), "2026-11-05T02:00:00.000Z", decision, delay === undefined ? null : new Date(Date.parse("2026-11-05T02:00:00Z") + delay * 1000).toISOString());
  clearInsightsCache(a);
}
async function study(a: Awaited<ReturnType<typeof setup>>, space = "personal") {
  const item = await upsertItem(a, undefined, { spaceId: space, title: "示例商城研究", kind: "watch" }, "user");
  const at = "2026-11-05T02:00:00.000Z", d = `d-${item.id}`;
  await run(a.db, "insert into study_directions(id,item_id,round,goal,approach,acceptance,state,created_at,updated_at) values(?,?,1,'核验退款','逐项验证','可复现','done',?,?)", d, item.id, at, at);
  for (const [i, result] of ["passed", "failed", "blocked", "unclear"].entries()) {
    const rid = i === 3 ? null : await seed(a, "study-trial", { space, input: { itemId: item.id }, at: i === 0 ? "2026-10-31T02:00:00.000Z" : at });
    await run(a.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",state,result,run_id,created_at,updated_at) values(?,?,?,1,?,'退款','核验','reported',?,?,?,?)`, `t-${item.id}-${i}`, item.id, d, i, result, rid, "2026-10-31T02:00:00.000Z", at);
  }
  for (const [i, state] of ["new", "confirmed", "rejected", "later", "duplicate"].entries())
    await run(a.db, "insert into study_findings(id,item_id,kind,title,repro,trials,state,created_at,updated_at) values(?,?,'defect',?,'复现步骤','[]',?,?,?)", `f-${item.id}-${i}`, item.id, `发现 ${i}`, state, at, at);
  await run(a.db, "insert into study_findings(id,item_id,kind,title,repro,trials,state,created_at,updated_at) values(?,?,'defect','旧发现刚判定','复现步骤','[]','confirmed','2026-10-31T02:00:00.000Z',?)", `old-${item.id}`, item.id, at);
  await run(a.db, "insert into study_directions(id,item_id,round,goal,approach,acceptance,state,created_at,updated_at) values(?,?,1,'核验通知','逐项验证','可复现','dropped',?,?)", `drop-${item.id}`, item.id, at, at);
  clearInsightsCache(a);
  return item;
}
it("研究只数期间记录，结果表、事项与运行明细、模型次数和导出可核对", async () => {
  const a = await setup(), item = await study(a);
  await seed(a, "study-trial", { input: { itemId: item.id }, ai: { model: "model-b" } });
  const s = (await report(a)).sections.find(s => s.id === "study")!;
  expect((await report(a)).sections.map(s => s.id).slice(6, 9)).toEqual(["delivery", "study", "knowledge"]);
  expect(s.description).toContain("发现多少不代表做得好坏");
  for (const [key, value] of Object.entries({ trials: 4, findings: 5, "findings:confirmed": 1, "findings:rejected": 1, "findings:pending": 2, directions: 2, "directions:done": 1, "directions:dropped": 1, "model:model-a": 2, "model:model-b": 1 }))
    expect((await metric(a, `study:${key}`)).value).toBe(value);
  for (const result of ["passed", "failed", "blocked", "unclear"]) {
    const m = await metric(a, `study:result:${item.id}:${result}`);
    expect(m.value).toBe(1); expect(m.cell).toMatchObject({ table: "试验结果", row: item.title });
  }
  expect((await insightRecords(a, "owner", filters, "study:trials")).records.map(r => r.link)).toEqual([expect.stringMatching(/^#\/runs\//), expect.stringMatching(/^#\/runs\//), expect.stringMatching(/^#\/runs\//), `#/items/${item.id}`]);
  for (const m of s.metrics) expect((await insightRecords(a, "owner", filters, m.key)).total).toBe(m.value);
  expect((await insightRecords(a, "owner", filters, "study:findings")).records.every(r => r.link === `#/items/${item.id}`)).toBe(true);
  expect((await insightRecords(a, "owner", filters, "study:directions")).records.every(r => r.link === `#/items/${item.id}`)).toBe(true);
  expect(await exportInsights(a, "owner", filters, "md")).toContain("## 研究");
  expect(await exportInsights(a, "owner", filters, "csv")).toContain('"研究","试验数","4"');
  const specific = (await report(a, { model: "model-a" })).sections.find(s => s.id === "study")!;
  expect(specific.metrics.find(m => m.key === "study:trials")?.value).toBe(3);
  expect(specific.metrics.some(m => m.key === "study:findings")).toBe(false);
});
async function flowItem(a: Awaited<ReturnType<typeof setup>>, opts: { started: string; ended: string | null; log: [string, string, string | null, string, string?, string?, string?][]; how?: string }) {
  const item = await upsertItem(a, undefined, { spaceId: "personal", title: "示例商城退款改造", kind: "todo" }, "user");
  const definition = { id: "delivery", name: "需求交付", stages: [{ id: "clarify", name: "澄清", needs: [] }, { id: "code", name: "编码", needs: ["clarify"] }] };
  await run(a.db, "insert into item_flows(item_id,flow_id,definition,started_at,ended_at,started_by,updated_at,round_started_at) values(?,?,?,?,?,'owner',?,?)", item.id, "delivery", JSON.stringify(definition), opts.started, opts.ended, opts.started, opts.started);
  for (const [stage, at, from, to, actor = "host", event, waiting] of opts.log)
    await run(a.db, "insert into item_stage_log(item_id,stage_id,at,from_state,to_state,actor,note,event,waiting_on) values(?,?,?,?,?,?,'',?,?)", item.id, stage, at, from, to, actor, event ?? null, waiting ?? null);
  if (opts.ended && opts.how) await run(a.db, "insert into item_flow_reviews(item_id,started_at,flow_id,user_id,ended_at,how,review,updated_at) values(?,?,'delivery','owner',?,?,'{}',?)", item.id, opts.started, opts.ended, opts.how, opts.ended);
  clearInsightsCache(a);
  return item;
}
it("流程按定义和阶段数在做、等你、卡住的平均小时数和返工，只算期间里的部分", async () => {
  const a = await setup();
  expect((await report(a)).sections.some(s => s.id === "flows")).toBe(false);
  const item = await flowItem(a, { started: "2026-11-03T00:00:00.000Z", ended: "2026-11-05T00:00:00.000Z", how: "completed", log: [
    ["clarify", "2026-11-03T00:00:00.000Z", null, "pending"], ["code", "2026-11-03T00:00:00.000Z", null, "pending"],
    ["clarify", "2026-11-03T00:00:00.000Z", "pending", "gated", "host", "gate-ask", "owner"],
    ["clarify", "2026-11-03T02:00:00.000Z", "gated", "pending", "owner", "gate-agree"], ["clarify", "2026-11-03T02:00:00.000Z", "pending", "doing"],
    ["clarify", "2026-11-03T05:00:00.000Z", "doing", "done"], ["code", "2026-11-03T05:00:00.000Z", "pending", "doing"],
    ["code", "2026-11-04T05:00:00.000Z", "doing", "blocked", "host", undefined, "owner"], ["code", "2026-11-04T07:00:00.000Z", "blocked", "doing"],
    ["code", "2026-11-04T08:00:00.000Z", "doing", "done"], ["code", "2026-11-04T09:00:00.000Z", "done", "pending", "owner", "reopen"],
    ["code", "2026-11-04T09:00:00.000Z", "pending", "doing"], ["code", "2026-11-04T10:00:00.000Z", "doing", "done"],
  ] });
  // Outside the period: neither its minutes nor its end count.
  await flowItem(a, { started: "2026-10-20T00:00:00.000Z", ended: "2026-10-25T00:00:00.000Z", how: "stopped", log: [["clarify", "2026-10-20T00:00:00.000Z", "pending", "doing"], ["clarify", "2026-10-21T00:00:00.000Z", "doing", "done"]] });
  for (const [key, value] of Object.entries({ items: 1, completed: 1, cut: 0, owner: 4, reworks: 1, "delivery:clarify:doing": 3, "delivery:clarify:owner": 2, "delivery:clarify:blocked": 0,
    "delivery:code:doing": 26, "delivery:code:blocked": 2, "delivery:code:owner": 2, "delivery:code:reworks": 1 }))
    expect((await metric(a, `flows:${key}`)).value).toBe(value);
  expect((await metric(a, "flows:delivery:code:doing")).cell).toEqual({ table: "流程「需求交付」各段（平均每件）", row: "编码", col: "在做" });
  expect((await insightRecords(a, "owner", filters, "flows:completed")).records.map(r => r.link)).toEqual([`#/items/${item.id}`]);
  expect((await report(a)).sections.map(s => s.id).slice(6, 9)).toEqual(["delivery", "flows", "knowledge"]);
  // From the 4th (local midnight 03T15:00Z): the code stage's first stretch is cut, the clarify stage is outside.
  expect((await metric(a, "flows:delivery:code:doing", { from: "2026-11-04" })).value).toBe(16);
  expect((await report(a, { from: "2026-11-04" })).sections.find(s => s.id === "flows")!.metrics.some(m => m.key.startsWith("flows:delivery:clarify"))).toBe(false);
  const filtered = (await report(a, { model: "model-a" })).sections.find(s => s.id === "flows")!;
  expect(filtered.empty).toBeTruthy(); expect(filtered.notes.length).toBe(1);
  const member = await createUser(a, { name: "示例成员" });
  expect((await report(a, {}, member.id)).sections.some(s => s.id === "flows")).toBe(false);
});
it("研究数出有改动的发现，以及改后重跑通过、仍然失败的", async () => {
  const a = await setup(), item = await study(a);
  const old = "2026-10-30T02:00:00.000Z";
  for (const [i, result] of [[0, "passed"], [1, "failed"], [3, null]] as const) {
    await run(a.db, "update study_findings set work_id=? where id=?", `w-${i}`, `f-${item.id}-${i}`);
    // Reruns finished outside the period still say what the change did.
    if (result) await run(a.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",state,result,fix_of,work_id,created_at,updated_at) values(?,?,?,1,?,'退款','核验','reported',?,?,?,?,?)`, `rerun-${i}`, item.id, `d-${item.id}`, 10 + i, result, `f-${item.id}-${i}`, `w-${i}`, old, old);
  }
  await run(a.db, "update study_findings set work_id='w-old' where id=?", `old-${item.id}`);
  clearInsightsCache(a);
  for (const [key, value] of Object.entries({ fixed: 3, passed: 1, failed: 1 })) expect((await metric(a, `study:findings:${key}`)).value).toBe(value);
  expect((await insightRecords(a, "owner", filters, "study:findings:passed")).records.map(r => r.id)).toEqual([`f-${item.id}-0`]);
  expect((await metric(a, "study:trials")).value).toBe(4);
  expect((await report(a, { model: "model-a" })).sections.find(s => s.id === "study")!.metrics.some(m => m.key === "study:findings:fixed")).toBe(false);
});
it("研究按事项可读空间隔离，权限撤销后不复用缓存，没有已交试验就不出现", async () => {
  const a = await setup();
  expect((await report(a)).sections.some(s => s.id === "study")).toBe(false);
  const space = await createSpace(a, { name: "共享研究" });
  const user = await createUser(a, { name: "示例成员" });
  await addMember(a, space.id, user.id, "reader");
  const item = await study(a, space.id), hidden = await study(a);
  expect((await metric(a, "study:trials", {}, user.id)).value).toBe(4);
  expect(JSON.stringify(await report(a, {}, user.id))).not.toContain(hidden.id);
  expect((await insightRecords(a, user.id, filters, "study:findings")).records.every(r => r.link === `#/items/${item.id}`)).toBe(true);
  await expect(() => report(a, { space: "personal" }, user.id)).rejects.toThrow("没有这个空间的阅读权限");
  await removeMember(a, space.id, user.id);
  expect((await report(a, {}, user.id)).sections.some(s => s.id === "study")).toBe(false);
  expect((await report(a, { from: "2026-11-10" })).sections.some(s => s.id === "study")).toBe(false);
  await run(a.db, "update study_trials set result=null,state='queued'"); clearInsightsCache(a);
  expect((await report(a)).sections.some(s => s.id === "study")).toBe(false);
});
it("场景表精确覆盖 RunKind，新类型必须有场景", () => {
  // Every module run kind: the ones named after the module are not in `adopts`, only in its `runKinds`.
  expect(Object.keys(sceneTable).sort()).toEqual([...new Set([...runKinds, ...moduleList.flatMap(m => [...(m.adopts?.runKinds ?? []), ...Object.keys(m.runKinds ?? {})])])].sort());
  expect(sceneOf({ kind: "agent", spec: "wiki-writer" })).toBe("文档与知识");
  expect(sceneOf({ kind: "agent", spec: "custom" })).toBe("排查");
  expect(sceneOf({ kind: "agent", via: "mention" })).toBe("提醒与跟进");
  expect(sceneOf({ kind: "agent", roles: "|meeting-assistant|" })).toBe("会议");
  expect(sceneOf({ kind: "intake-meeting-check" })).toBe("会议");
  expect(sceneOf({ kind: "agent", roles: "|intake-meeting-check|" })).toBe("会议");
  expect(scenes).toContain("其他");
});
it("定时的空转不算使用：安静结束的巡检、唤醒归后台，提醒了人的才算提醒与跟进", () => {
  for (const kind of ["heartbeat", "wake", "item-settle", "work-state"]) {
    expect(sceneOf({ kind, quiet: 1 })).toBe("整理（后台）");
    expect(sceneOf({ kind, quiet: 0 })).toBe("提醒与跟进");
  }
  // A quiet answer or handling is still someone's request.
  expect(sceneOf({ kind: "ask", quiet: 1 })).toBe("问答");
  expect(sceneOf({ kind: "mention", quiet: 1 })).toBe("提醒与跟进");
});

it.each([
  ["旧做法", "legacy", "legacy"],
  ["共用阶梯", "shared", "single"],
] as const)("%s下没有运行时，空板块有明确空状态，不用零冒充结果", async (_, ladder, claim) => {
  const a = await setup();
  a.config.firstLook.ladder = ladder;
  testLarkConfig(a).replyClaim = claim;
  const { sections } = await report(a);
  const empty = sections.filter(s => s.id !== "yield");
  expect(empty).toHaveLength(12);
  for (const s of empty) { expect(s.empty).toBeTruthy(); expect(s.error).toBeUndefined(); expect(s.metrics).toEqual([]); }
  const totals = sections.filter(s => s.id === "yield");
  if (ladder === "legacy") expect(totals).toEqual([]);
  else expect(totals).toMatchObject([{
    claims7d: 0, handoffs7d: 0, ladderToday: { quick: { used: 0, limit: null }, deep: { used: 0, limit: null } },
  }]);
});
it("用量按本地天分场景、周内身份去重，整理单列且不进入成功率", async () => {
  const a = await setup();
  await seed(a, "ask", { by: "user:owner", at: "2026-11-04T16:00:00.000Z" });
  await seed(a, "ask", { by: "user:owner", status: "failed" }); await seed(a, "ingest", { status: "failed" });
  await seed(a, "guest", { by: "bot:example", output: { verdict: "answer" } });
  await seed(a, "agent", { by: "user:member-a", status: "cancelled" });
  expect((await metric(a, "usage:total")).value).toBe(4); expect((await metric(a, "usage:upkeep")).value).toBe(1);
  expect((await metric(a, "usage:success")).value).toBe(66.7);
  expect((await metric(a, "usage:total", { housekeeping: true })).value).toBe(5);
  expect((await metric(a, "usage:success", { housekeeping: true })).value).toBe(66.7);
  expect((await metric(a, "usage:week:2026-11-02:0")).value).toBe(1);
  expect((await metric(a, "usage:week:2026-11-02:1")).value).toBe(1);
  const chart = (await report(a)).sections[0].charts[0]; const i = chart.labels.indexOf("2026-11-05");
  expect(chart.series.find(s => s.name === "问答")!.values[i]).toBe(3);
});
it("覆盖按场景、空间、档案、会话计数，过滤器可组合", async () => {
  const a = await setup(); await seed(a, "agent", { input: { spec: "writer", lark: { bot: "example-bot" } }, place: "示例文档群", by: "user:owner" }); await seed(a, "code");
  expect((await metric(a, "coverage:scene:文档与知识")).value).toBe(1);
  expect((await metric(a, "coverage:space:personal")).value).toBe(2);
  expect((await metric(a, "coverage:profile:writer")).value).toBe(1);
  expect((await metric(a, "coverage:chat:示例文档群")).value).toBe(1);
  expect((await metric(a, "usage:total", { profile: "writer", bot: "example-bot", by: "user:owner", scene: "文档与知识", model: "model-a", chat: "示例文档群" })).value).toBe(1);
});
it("有人找你漏斗区分预筛、分诊、代查、代答、通知反应和等待重试", async () => {
  const a = await setup();
  await seed(a, "mention", { quiet: true }); await seed(a, "mention", { quiet: true, input: { waited: 1 } });
  await seed(a, "mention", { output: { triage: { action: "ignore" } } });
  const handle = await seed(a, "agent", { via: "mention" });
  const source = await seed(a, "mention", { via: "mention", output: { triage: { action: "handle" }, handleRun: handle } });
  await sample(a, source, "sent", undefined, handle);
  await run(a.db, "insert into notifications(id,at,title,body,context,user_id,outcome) values(?,?,?,?,?,?,?)", "notice-a", "2026-11-05T03:00:00.000Z", "不返回的标题", "不返回的通知正文", JSON.stringify({ runId: handle }), "owner", "acted");
  clearInsightsCache(a);
  expect((await metric(a, "shield:reached")).value).toBe(3); expect((await metric(a, "shield:screened")).value).toBe(1);
  expect((await metric(a, "shield:triaged")).value).toBe(2); expect((await metric(a, "shield:handled")).value).toBe(1);
  expect((await metric(a, "shield:delivered")).value).toBe(1); expect((await metric(a, "shield:answered")).value).toBe(1);
  expect((await metric(a, "shield:outcome:acted")).value).toBe(1);
});
it("访客不足十个样本不画时间对比，拒答和忽略不算回答用时", async () => {
  const a = await setup(); await seed(a, "guest", { by: "lark:example", seconds: 80, output: { verdict: "answer" } }); await seed(a, "guest", { by: "lark:example", seconds: 5, output: { verdict: "ignore" } });
  expect((await metric(a, "others:questions")).value).toBe(2); expect((await metric(a, "others:people")).value).toBe(1);
  expect(await metric(a, "others:median")).toMatchObject({ value: 80, samples: 1 });
  expect((await report(a)).sections.find(s => s.id === "others")!.charts.some(c => c.title.startsWith("已完成样本"))).toBe(false);
});
it("十个有效访客回答和十个本人样本才画基线条，计算中位数和P90", async () => {
  const a = await setup();
  for (let i = 1; i <= 10; i++) { await seed(a, "guest", { by: "lark:example", seconds: i * 10, output: { verdict: "answer" } }); await sample(a, await seed(a, "mention"), null, i * 100); }
  expect((await metric(a, "others:median")).value).toBe(55); expect((await metric(a, "others:p90")).value).toBe(90); expect((await metric(a, "others:owner")).value).toBe(550);
  expect((await report(a)).sections.find(s => s.id === "others")!.charts[0].series[0].values).toEqual([55, 550]);
});
it("质量按有反馈的不同运行算率，草稿裁决不混入自动代答", async () => {
  const a = await setup(), first = await seed(a), second = await seed(a);
  for (const [i, runId, polarity] of [[1, first, "negative"], [2, first, "negative"], [3, second, "positive"]] as const) await run(a.db, "insert into feedback(id,message_id,run_id,actor_id,actor_kind,emoji,polarity,at) values(?,?,?,?,?,?,?,?)", `f${i}`, `msg${i}`, runId, "example", "owner", "test", polarity, "2026-11-05T03:00:00.000Z");
  for (const decision of ["sent", "edited", "dropped", "auto"]) await sample(a, await seed(a, "mention"), decision);
  expect((await metric(a, "quality:negative")).value).toBe(2); expect((await metric(a, "quality:negativeRate")).value).toBe(50); expect((await metric(a, "quality:draft:rate")).value).toBe(33.3);
});
it("质量评审按check计采纳与拒绝，抽检排除未核完，复盘和决策不读材料", async () => {
  const a = await setup(), id = await seed(a, "code");
  await run(a.db, "insert into reviews(id,code_run_id,check_name,verdict,created_at) values(?,?,?,?,?)", "r1", id, "功能", "issues", "2026-11-05T03:00:00.000Z");
  for (const state of ["accepted", "rejected", "merged", "open"]) await run(a.db, "insert into review_findings(review_id,severity,title,state) values(?,?,?,?)", "r1", "normal", "不返回问题正文", state);
  for (const [i, verdict] of ["ok", "style", "wrong", "unchecked"].entries()) await run(a.db, "insert into quality_audits(id,at,pipeline,space_id,target,written_at,audit_run,verdict) values(?,?,?,?,?,?,?,?)", `audit${i}`, "2026-11-05T03:00:00.000Z", "ingest", "personal", "page-a", "2026-11-05T03:00:00.000Z", id, verdict);
  for (const [i, verdict] of ["win", "tie", "loss"].entries()) await run(a.db, "insert into replays(id,signal,axis,as_of,base_run_id,at,verdict,variant) values(?,?,?,?,?,?,?,?)", `replay${i}`, "normal", "K1", "2026-11-05", id, "2026-11-05T03:00:00.000Z", verdict, JSON.stringify({ skillName: "example-skill" }));
  await run(a.db, `insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold,label,ref) values(?,?,?,?,?,?,?,?,?,?,?,?)`, "d1", "2026-11-05T03:00:00.000Z", "triage", "test", "不返回问题", "不返回材料", "{}", "ignore", "notify", .6, "needed", id);
  expect((await metric(a, "quality:check:功能:accepted")).value).toBe(1); expect((await metric(a, "quality:check:功能:rejected")).value).toBe(1);
  expect((await metric(a, "quality:audit:page")).value).toBe(66.7); expect((await metric(a, "quality:replay:win")).value).toBe(1); expect((await metric(a, "quality:lowered")).value).toBe(1); expect((await metric(a, "quality:misses")).value).toBe(0);
  expect((await metric(a, "knowledge:skill:example-skill:all")).value).toBe(3);
});
it("交付按首轮合并后续轮次和状态，延迟以发起至应用计", async () => {
  const a = await setup(), root = await seed(a, "code");
  await seed(a, "code", { at: "2026-11-06T02:00:00.000Z", input: { continueFrom: root }, output: { verdict: "approved", appliedAt: "2026-11-06T02:00:00.000Z" } });
  await seed(a, "code", { output: { discardedAt: "2026-11-07T02:00:00.000Z" } });
  expect((await metric(a, "delivery:started")).value).toBe(2); expect((await metric(a, "delivery:approved")).value).toBe(1); expect((await metric(a, "delivery:applied")).value).toBe(1); expect((await metric(a, "delivery:discarded")).value).toBe(1); expect((await metric(a, "delivery:rounds")).value).toBe(1.5); expect((await metric(a, "delivery:time")).value).toBe(24);
});
it("知识按purpose计召回与used引用率，没有阅读用途时说清楚", async () => {
  const a = await setup(), id = await seed(a);
  for (const [purpose, used] of [["answer", 1], ["answer", 0], ["upkeep", 1]] as const) await run(a.db, "insert into memory_recalls(memory_id,run_id,purpose,used,at) values(?,?,?,?,?)", "not-a-real-memory", id, purpose, used, "2026-11-05T03:00:00.000Z");
  await run(a.db, "insert into page_reads(space_id,slug,day,n) values(?,?,?,?)", "personal", "page-a", "2026-11-05", 2);
  expect((await metric(a, "knowledge:recall:answer")).value).toBe(2); expect((await metric(a, "knowledge:hit:answer")).value).toBe(50); expect((await metric(a, "knowledge:recall:upkeep")).value).toBe(1);
  expect((await metric(a, "knowledge:read")).note).toContain("无法区分");
  expect((await report(a, { by: "user:owner" })).sections.find(s => s.id === "knowledge")!.metrics.find(m => m.key === "knowledge:read")).toBeUndefined();
});
it("新增材料只统计已完成的预判跳过和合并精读，按可见运行筛选，零批次隐藏", async () => {
  const a = await setup();
  const skipped = { ingestOutcome: "skipped" }, merged = { ingestOutcome: "merged" };
  const skipKey = "distill:ingest:skipped", mergeKey = "distill:ingest:merged";
  await seed(a, "ingest", { quiet: true });
  await seed(a, "ingest", { output: merged, status: "failed" });
  await seed(a, "ingest-shadow", { output: skipped });
  await seed(a, "ingest", { output: skipped, at: "2026-10-31T02:00:00.000Z" });
  expect(await metric(a, skipKey)).toBeUndefined();
  expect(await metric(a, mergeKey)).toBeUndefined();

  await createUser(a, { id: "member-a", name: "小王" });
  await createSpace(a, { id: "shared", name: "项目 A" });
  await addMember(a, "shared", "member-a");
  await seed(a, "ingest", { output: skipped, quiet: true });
  const mine = await seed(a, "ingest", { user: "member-a", space: "shared", output: skipped, quiet: true });
  const read = await seed(a, "ingest", { user: "owner", space: "shared", output: merged, quiet: true });
  expect(await metric(a, skipKey)).toMatchObject({ label: "精读前预判为不用读的批次", value: 2 });
  expect(await metric(a, mergeKey)).toMatchObject({ label: "合并等待后一次读完的批次", value: 1 });
  expect((await metric(a, skipKey, { space: "shared" })).value).toBe(1);
  expect(await metric(a, mergeKey, {}, "member-a")).toBeUndefined();
  expect((await insightRecords(a, "member-a", filters, skipKey)).records.map(r => r.link)).toEqual([`#/runs/${mine}`]);
  expect((await insightRecords(a, "owner", filters, mergeKey)).records.map(r => r.link)).toEqual([`#/runs/${read}`]);
});
it("成本按后端、模型与场景计时，缺失AI独立列出，后台默认排除", async () => {
  const a = await setup(); await seed(a, "ask", { seconds: 3600 }); await seed(a, "ingest", { seconds: 7200 });
  expect((await metric(a, "cost:backend:test-backend")).value).toBe(1); expect((await metric(a, "cost:backend:hours:test-backend")).value).toBe(1);
  expect((await metric(a, "cost:model:hours:model-a", { housekeeping: true })).value).toBe(3);
});
it("比较使用紧邻同跨度的本地日期，仅compare开启时有previous", async () => {
  const a = await setup(); await seed(a); await seed(a, "ask", { at: "2026-10-25T01:00:00.000Z" });
  expect((await metric(a, "usage:total")).previous).toBeUndefined(); expect((await metric(a, "usage:total", { compare: true })).previous).toBe(1);
  expect((await metric(a, "usage:total", { compare: "false" })).previous).toBeUndefined();
});
it("成员只见自己触发或拥有且有可读空间的运行，导出与明细不泄露访客正文", async () => {
  const a = await setup(); await createUser(a, { id: "member-a", name: "示例成员" }); await createSpace(a, { id: "shared", name: "示例共享空间" }); await addMember(a, "shared", "member-a");
  await seed(a, "ask", { space: "shared", by: "user:owner" }); await seed(a, "ask", { user: "member-a", space: "shared", by: "user:member-a" }); await seed(a, "ask", { user: "member-a", space: "personal" });
  await seed(a, "guest", { space: "shared", by: "lark:example", input: { text: "绝不返回的访客正文" }, output: { answer: "绝不返回的访客答案", verdict: "answer" } });
  expect((await metric(a, "usage:total", {}, "member-a")).value).toBe(1);
  const member = await report(a, {}, "member-a"); expect(member.options.people).toEqual(["user:member-a"]);
  const owner = await report(a); const m = owner.sections.flatMap(s => s.metrics).find(m => m.key === "others:questions")!;
  const rows = await insightRecords(a, "owner", filters, m.key);
  for (const serialized of [JSON.stringify(owner), JSON.stringify(member), JSON.stringify(rows), await exportInsights(a, "owner", filters, "md"), await exportInsights(a, "owner", filters, "csv")]) expect(serialized).not.toMatch(/绝不返回|不应返回|不返回的/);
  const root = await seed(a, "code", { user: "member-a", space: "shared" });
  const hidden = await seed(a, "code", { user: "owner", space: "personal", input: { continueFrom: root }, output: { appliedAt: "2026-11-06T02:00:00.000Z" } });
  expect((await metric(a, "delivery:applied", {}, "member-a")).value).toBe(0);
  expect(JSON.stringify(await insightRecords(a, "member-a", filters, "delivery:rounds"))).not.toContain(hidden);
});
it("本地日期边界、DST、180天上限、无效日期与默认30天", async () => {
  const a = await setup(), f = normalizeFilters(a, filters);
  expect(f.start).toBe("2026-10-31T15:00:00.000Z"); expect(f.end).toBe("2026-11-15T15:00:00.000Z");
  expect(normalizeFilters(a).days).toBe(30);
  expect(() => normalizeFilters(a, { from: "2026-01-01", to: "2026-07-01" })).toThrow("180");
  expect(() => normalizeFilters(a, { from: "2026-02-30", to: "2026-03-01" })).toThrow("日期");
  expect(() => normalizeFilters(a, { from: "2026-11-16", to: "2026-11-15" })).toThrow("180");
  a.config.timezone = "America/New_York"; const dst = normalizeFilters(a, { from: "2026-11-01", to: "2026-11-01" });
  expect(Date.parse(dst.end) - Date.parse(dst.start)).toBe(25 * 3600_000);
});
it("Markdown逐板块成表、CSV转义公式，导出图表数据和空态", async () => {
  const a = await setup(); await seed(a, "ask", { place: '=HYPERLINK("example")' });
  const md = await exportInsights(a, "owner", filters, "md"), csv = await exportInsights(a, "owner", filters, "csv");
  expect(md).toContain("## 用了多少"); expect(md).toContain("## 花了多少时间");
  expect(csv.startsWith("\uFEFF")).toBe(true); expect(csv).toContain('""example""'); expect(csv).toContain("图表数据");
  expect(md).toContain("还没有人直接问过机器人");
});
it("日聚合查询使用唯一的新覆盖索引，SQLite字节码不读runs表或解析JSON", async () => {
  const a = await setup(); await seed(a);
  const plan = await queryPlan(a.db, DAILY_SQL, ["2026-11-01", "2026-11-16"], ["runs_insights"]);
  // PostgreSQL: the index serves the window (checked by queryPlan); what follows is SQLite's bytecode.
  if (plan.sqlite === null) return;
  expect(plan.sqlite).toMatch(/USING (COVERING )?INDEX runs_insights/);
  const ops = await all<{ opcode: string; p1: number; p2: number; p4: string | null }>(a.db, `explain ${DAILY_SQL}`, "2026-11-01", "2026-11-16");
  const tableCursor = ops.find(o => o.opcode === "OpenRead" && o.p4?.match(/^\d+$/))?.p1;
  expect(ops.filter(o => o.opcode === "Function")).toEqual([]);
  expect(ops.filter(o => o.opcode === "Column" && o.p1 === tableCursor)).toEqual([]);
});
it("短时缓存复用同筛选结果，权限变更立即失效，单一板块错误不清空页面", async () => {
  const a = await setup(); await seed(a); const first = await report(a); expect(await report(a)).toBe(first);
  await createUser(a, { id: "member-b", name: "示例成员" }); await createSpace(a, { id: "shared", name: "示例共享空间" }); await addMember(a, "shared", "member-b");
  await seed(a, "ask", { user: "member-b", space: "shared" });
  expect((await metric(a, "usage:total", {}, "member-b")).value).toBe(1);
  await removeMember(a, "shared", "member-b");
  expect((await report(a, {}, "member-b")).sections[0].empty).toBeTruthy();
  await exec(a.db, "drop table review_findings"); clearInsightsCache(a);
  const r = await report(a); expect(r.sections.find(s => s.id === "quality")!.error).toBeTruthy(); expect(r.sections[0].metrics[0].value).toBe(2);
});

it("数据页每次读缓存都核对权限，首次取数沿用同一次查询的结果", async () => {
  const a = await setup();
  const user = await createUser(a, { name: "示例成员" });
  const spaces = vi.spyOn(users, "accessibleSpaces");
  const runs = vi.spyOn(permissions, "runAudience");
  try {
    for (const n of [1, 2]) {
      await readAhead(a, user.id, filters);
      expect(spaces).toHaveBeenCalledTimes(n);
      expect(runs).toHaveBeenCalledTimes(n);
    }
  } finally { spaces.mockRestore(); runs.mockRestore(); }
});
