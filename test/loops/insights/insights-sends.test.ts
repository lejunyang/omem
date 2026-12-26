import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { rememberModelNames } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { recordModelSend } from "../../../src/kernel/agent/ai/model-sends.ts";
import { exportInsights, insightBreakdown, insights, insightsOverview } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Tokyo";
});
afterEach(() => {
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

const period = { from: "2026-12-20", to: "2026-12-21" };
const onlySends = { sections: ["sends"] };
const start = Date.parse("2026-12-19T15:00:00Z");
const decision = { at: start, site: "decision", task: "triage", provider: "demo", model: "ep-demo" } as const;

it("按实例日期取三天中的两天，跨发送处合并任务，按提供方分开同名模型", async () => {
  await rememberModelNames({ "ep-demo": "模型 A" });
  await recordModelSend(app, { ...decision, at: start - 1, task: "outside" }, "ok", { input: 999, output: 999 });
  await recordModelSend(app, decision, "ok", { input: 10, output: 2 });
  await recordModelSend(app, decision, "refused");
  await recordModelSend(app, decision, "refused");
  await recordModelSend(app, { ...decision, site: "oneoff", task: "embed", model: "small" }, "ok", { input: 20 });
  const end = Date.parse("2026-12-21T14:59:59.999Z");
  await recordModelSend(app, { ...decision, at: end, site: "oneoff" }, "failed");
  const agent = { ...decision, at: end, site: "agent", task: "ask", provider: "agent-a" } as const;
  await recordModelSend(app, agent, "ok", { input: 40, output: 5 });
  await recordModelSend(app, agent, "failed");

  const [s] = (await insights(app, "owner", period, onlySends)).sections;
  expect(s).toMatchObject({
    id: "sends", title: "发了多少次模型请求",
    description: "决策模型、不建运行的一次性调用和 Agent 启动各发了多少次，被限流或额度拒绝了多少。只数真正发出去的请求，排队等到过期的不算。",
    notes: ["2026-12-19 起开始记，之前的没有。token 只算对方报了用量的那些。"],
  });
  expect(s.metrics.map(m => [m.label, m.value, m.unit])).toEqual([
    ["发出的请求", 7, "次"], ["被拒绝", 2, "次"], ["失败", 2, "次"], ["输入 token", 70, "token"], ["输出 token", 7, "token"],
  ]);
  expect(s.charts).toMatchObject([
    { kind: "area", stack: true, unit: "次", labels: ["2026-12-20", "2026-12-21"], series: [
      { name: "决策模型", values: [3, 0] }, { name: "一次性调用", values: [1, 1] }, { name: "Agent 启动", values: [0, 2] },
    ] },
    { kind: "hbar", unit: "次", labels: ["triage", "ask", "embed"], series: [
      { name: "发出的请求", values: [4, 2, 1] }, { name: "被拒绝", values: [2, 0, 0] }, { name: "失败", values: [1, 1, 0] },
    ] },
    { kind: "hbar", unit: "次", labels: ["demo · 模型 A", "agent-a · 模型 A", "demo · small"], series: [{ values: [4, 2, 1] }] },
    { title: "按通道", kind: "hbar", unit: "次", labels: ["P1 保时效", "P2 常规", "P3 可延迟", "P0 即时", "没分通道"],
      series: [{ name: "发出的请求", values: [4, 0, 0, 2, 1] }] },
  ]);
});

it("拦下的请求单列次数，日图、任务、模型和通道都只数发出的请求", async () => {
  const attempt = { ...decision, task: "heartbeat" };
  await recordModelSend(app, attempt, "ok");
  await recordModelSend(app, attempt, "held");
  await recordModelSend(app, attempt, "held");
  await recordModelSend(app, { ...decision, task: "reply-outcome", model: "other" }, "held");
  const [s] = (await insights(app, "owner", period, onlySends)).sections;
  expect(s.metrics.map(m => [m.label, m.value])).toEqual([
    ["发出的请求", 1], ["被拒绝", 0], ["失败", 0], ["被上限拦下", 3],
  ]);
  const [days, tasks, models, lanes] = s.charts;
  expect(days.series[0].values).toEqual([1, 0]);
  expect(tasks.labels).toEqual(["heartbeat"]);
  expect(tasks.series[0].values).toEqual([1]);
  expect(models.series[0].values).toEqual([1]);
  expect(lanes.series[0].values).toEqual([0, 1, 0, 0, 0]);
});

it("巡检按本地日期分开数预查、间隔和多看，只有跳过记录时也显示", async () => {
  const second = start + 86_400_000;
  for (const [id, at, heartbeatDefer] of [
    ["early", start - 1, "gap"], ["first", start, "precheck"], ["again", start + 1, "precheck"],
    ["judged", start + 2, undefined], ["held", second, "gap"],
  ] as const) {
    await run(app.db, "insert into runs(id,kind,status,created_at,output) values(?,'heartbeat','done',?,?)",
      id, new Date(at).toISOString(), JSON.stringify({ gated: true, heartbeatDefer }));
  }
  for (const [id, at, taken, label] of [
    ["lowered", second, "yes", "unneeded"], ["skipped", second, "no", "unneeded"],
    ["needed", second, "yes", "needed"], ["late", second + 86_400_000, "yes", "unneeded"],
  ] as const) {
    await run(app.db, `insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold,label)
      values(?,?,'heartbeat','demo','{}','{}','{}','no',?,0.6,?)`, id, new Date(at).toISOString(), taken, label);
  }
  await recordModelSend(app, { ...decision, task: "heartbeat", at: second }, "ok");
  const [first] = (await insights(app, "owner", { ...period, to: period.from }, onlySends)).sections;
  expect(first.empty).toBeUndefined();
  expect(first.metrics.map(m => [m.label, m.value])).toEqual([["判断后直接跳过的轮次", 2]]);
  const [both] = (await insights(app, "owner", period, onlySends)).sections;
  expect(both.metrics.map(m => [m.label, m.value])).toEqual([
    ["发出的请求", 1], ["被拒绝", 0], ["失败", 0],
    ["判断后直接跳过的轮次", 2], ["因为间隔没到而推后的轮次", 1], ["起了 Agent 但没有要说的轮次", 1],
  ]);
});

it("分级决策按本地日期统计，影子另列，零值省略", async () => {
  for (const [id, at, shadow, adopted, choice, label] of [
    ["early", start - 1, 0, 1, "no", "needed"],
    ["answer", start, 0, 1, "no", "needed"],
    ["shadow", start, 1, 0, "yes", null],
  ] as const) {
    await run(app.db, `insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold,label,
      group_id,tier,shadow,adopted,task,stop_choice)
      values(?,?,'ingest-precheck','模型 A','{}','{}','{}',?,'no',0.7,?,?,1,?,?,'ingest-precheck','no')`,
    id, new Date(at).toISOString(), choice, label, String(at), shadow, adopted);
  }
  const [s] = (await insights(app, "owner", period, onlySends)).sections;
  expect(s.metrics.map(m => [m.cell?.row, m.cell?.col, m.value])).toEqual([
    ["ingest-precheck · 模型 A", "回答", 1],
    ["ingest-precheck · 模型 A", "与采用结论一致", 1],
    ["ingest-precheck · 模型 A", "漏看", 1],
    ["ingest-precheck · 模型 A（影子）", "回答", 1],
  ]);
});

it("同一组内按题对照采用行，原模型池的回答也分题显示", async () => {
  for (const [id, scene, tier, label] of [["a", "mine", 1, "needed"], ["b", "alert", 1, "unneeded"], ["c", "mine", null, "unneeded"]] as const) {
    await run(app.db, `insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold,label,
      group_id,tier,task,stop_choice) values(?,?,?,'模型 A','{}','{}','{}','no','no',0.7,?,?,?,'ingest-precheck','no')`,
    id, new Date(start).toISOString(), scene, label, tier ? "tiered" : "pool", tier);
  }
  const [s] = (await insights(app, "owner", period, onlySends)).sections;
  expect(s.metrics.map(m => [m.cell?.row, m.cell?.col, m.value])).toEqual([
    ["ingest-precheck · alert · 模型 A", "回答", 1],
    ["ingest-precheck · alert · 模型 A", "与采用结论一致", 1],
    ["ingest-precheck · mine · 模型 A", "回答", 2],
    ["ingest-precheck · mine · 模型 A", "与采用结论一致", 2],
    ["ingest-precheck · mine · 模型 A", "漏看", 1],
  ]);
});

it("空窗口只给空状态，有请求时补齐空白日期，输入和输出都是零才省去 token", async () => {
  await recordModelSend(app, decision, "failed");
  await recordModelSend(app, { ...decision, at: start + 86_400_000 }, "ok", { input: 12 });
  const first = { from: "2026-12-19", to: "2026-12-19" };
  expect((await insights(app, "owner", first, onlySends)).sections[0]).toMatchObject({ empty: "这段时间还没有记录。", metrics: [], charts: [] });
  const [s] = (await insights(app, "owner", { ...first, to: period.from }, onlySends)).sections;
  expect(s.metrics.map(m => m.value)).toEqual([1, 0, 1]);
  expect(s.charts[0].series[0].values).toEqual([0, 1]);
  expect((await insights(app, "owner", period, onlySends)).sections[0].metrics.map(m => m.value)).toEqual([2, 0, 1, 12, 0]);
});

it("任务超过 20 个时最后一行合并剩余任务的三项次数，模型只列前 12 个", async () => {
  for (let i = 1; i <= 22; i++) {
    await run(app.db, "insert into model_sends(day,site,task,provider,model,outcome,sends,tokens_in,tokens_out) values(?, 'oneoff', ?, 'demo', ?, ?, ?, 0, 0)",
      period.from, `task-${i}`, `model-${i}`, i === 1 ? "failed" : i === 2 ? "refused" : "ok", i);
  }
  const [s] = (await insights(app, "owner", period, onlySends)).sections;
  const [, tasks, models] = s.charts;
  expect(tasks.labels).toEqual([...Array.from({ length: 19 }, (_, i) => `task-${22 - i}`), "其他"]);
  expect(tasks.series.map(x => x.values.at(-1))).toEqual([6, 2, 1]);
  expect(tasks.series[0].values.reduce((a, b) => a + b)).toBe(s.metrics[0].value);
  expect(models.labels).toEqual(Array.from({ length: 12 }, (_, i) => `demo · model-${22 - i}`));
});

it("只有能看全实例运行的人在查看全库时能看到请求统计，收回权限后缓存也不再可见", async () => {
  const member = await createUser(app, { id: "member-a", name: "小王" });
  await recordModelSend(app, decision, "ok");
  expect((await insights(app, "owner", period, onlySends)).sections[0].metrics[0].value).toBe(1);
  for (const filter of [{ space: "personal" }, { model: "ep-demo" }]) {
    expect((await insights(app, "owner", { ...period, ...filter }, onlySends)).sections).toEqual([]);
  }
  app.config.members.ownerSeesPersonal = false;
  for (const viewer of [member.id, "owner"]) {
    expect((await insightsOverview(app, viewer, period)).index.map(s => s.id)).not.toContain("sends");
    expect((await insights(app, viewer, period, onlySends)).sections).toEqual([]);
    expect(await exportInsights(app, viewer, period, "csv")).not.toContain("发了多少次模型请求");
    await expect(() => insightBreakdown(app, viewer, period, "sends:total")).rejects.toThrow("没有这项统计的明细");
  }
});
