import { afterEach, describe, expect, it, vi } from "vitest";
import { issueToolToken, callTool, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { localStamp } from "../../../src/core/util.ts";
import { collectDue, nextTake, scriptTakes } from "../../../src/context/metrics/collect.ts";
import { changeOf, defineMetric, getMetric, metricCharts, metricPoints, metricTable, recordPoints, type Metric } from "../../../src/context/metrics/metrics.ts";
import { readOutput, saveMetric, scriptDue, takeByScript, takeWindow, TRIES } from "../../../src/context/metrics/script-take.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { wakeScripts, type ScriptArgs } from "../../../src/kernel/runs/script-watch.ts";
import { deleteProbe, saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { testApp } from "../../helpers.ts";

const DAY = 86400_000, OWNER = { by: "owner" as const, userId: "owner" };
type App = Awaited<ReturnType<typeof testApp>>;
const today = (app: App, at = Date.now()) => localStamp(at, app.config.timezone).slice(0, 10);
const back = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);
const daysOf = (a: ScriptArgs) => {
  const out: string[] = [];
  for (let d = String(a.from); d <= String(a.to); d = back(d, -1)) out.push(d);
  return out;
};
/** Noon of the day `n` days from now: past every metric's hour. */
const noon = (app: App, n = 0) => {
  const now = Date.now() + n * DAY, [h, m] = localStamp(now, app.config.timezone).slice(11, 16).split(":").map(Number);
  return now + (12 * 60 - h * 60 - m) * 60_000;
};
const save = (app: App, name = "日报", code = "console.log('[]')") => saveProbe(app, { name, description: "按天给数", runtime: "node", code }, "owner");

/** What the saved script prints, without starting a program. */
type Print = (args: ScriptArgs) => unknown;
function printing(print: Print) {
  const now = { print };
  vi.spyOn(wakeScripts()!, "tryOnce").mockImplementation(async (_app, _name, args) => {
    const out = now.print(args);
    return out instanceof Error ? { ok: false, output: "", error: out.message, ms: 5, runId: "r-test" } : { ok: true, output: typeof out === "string" ? out : JSON.stringify(out), ms: 5, runId: "r-test" };
  });
  return now;
}
const steady: Print = (a) => daysOf(a).map((at) => ({ at, value: 100 }));
async function bound(app: App, over: Record<string, unknown> = {}) {
  await save(app);
  const { metric } = await saveMetric(app, { name: "提交次数", unit: "次", query: "日报里的提交次数", schedule: "daily", script: { name: "日报" }, ...over }, OWNER);
  return metric.id;
}
const patrol = async (app: App, at: number) => { await collectDue(app, at); await scriptTakes(app); };
const agentRuns = (app: App) => listRuns(app, { kind: "agent" });
const told = (app: App) => all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '指标%'");
const values = async (app: App, id: string) => (await metricPoints(app, id)).map((p) => [p.at, p.value]);

afterEach(async () => { vi.restoreAllMocks(); await new Promise<void>((r) => setImmediate(r)); });

describe("脚本取数", () => {
  it("用工具绑上真的脚本：先跑一次记下两周的数，之后巡检按时跑它，不起 Agent", async () => {
    const app = await testApp();
    await save(app, "日报", `import { readFileSync } from "node:fs";
      const { args, via } = JSON.parse(readFileSync(0, "utf8"));
      const out = [];
      for (let d = Date.parse(args.from); d <= Date.parse(args.to); d += 864e5) out.push({ at: new Date(d).toISOString().slice(0, 10), value: args.base, dims: { 端: "PC" }, note: via });
      console.log(JSON.stringify({ points: out }));`);
    const t = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    const made = await callTool(t, "metric_define", { name: "提交次数", unit: "次", schedule: "daily", script: { name: "日报", args: { base: 7 } } });
    expect(made.isError, made.text).toBe(false);
    expect(made.text).toContain("试跑通过");
    expect(made.text).toContain("新的 14 条");
    const m = (await getMetric(app, "提交次数"))!;
    expect(await metricPoints(app, m.id)).toHaveLength(14);
    expect((await metricPoints(app, m.id)).at(-1)).toMatchObject({ at: back(today(app), 1), value: 7, dims: { 端: "PC" }, note: "metric" });
    expect((await callTool(t, "metric_read", { metric: m.id })).text).toContain("宿主按时跑脚本「日报」");
    await patrol(app, noon(app, 2));
    expect((await metricPoints(app, m.id)).at(-1)!.at).toBe(back(today(app, noon(app, 2)), 1));
    expect(await agentRuns(app)).toEqual([]);
    expect((await listRuns(app, { kind: "probe" })).map((r) => r.title)).toEqual(["取指标「提交次数」", "取指标「提交次数」"]);
    expect((await callTool(t, "metric_define", { name: "另一个", unit: "次", schedule: "daily", script: { name: "没有的" } })).text).toContain("日报");
    expect(await getMetric(app, "另一个")).toBeNull();
  }, 30_000);

  it("漏掉的日子下次补上；还缺的写明，数还没出就过几小时再取，不当成 0", async () => {
    const app = await testApp(), p = printing(steady), id = await bound(app);
    // Off for four days, then back.
    const at = noon(app, 5), yesterday = back(today(app, at), 1), hole = back(yesterday, 2);
    p.print = (a) => daysOf(a).filter((d) => d !== hole && d !== yesterday).map((d) => ({ at: d, value: 90 }));
    await patrol(app, at);
    const s = (await getMetric(app, id))!;
    expect(s.take!.recent.at(-1)).toMatchObject({ ok: true, added: 3, changed: 3, missing: [hole, yesterday] });
    expect(await values(app, id)).not.toContainEqual([hole, 0]);
    expect(s.lastError).toBeUndefined();
    // Yesterday's figure was not out: again in three hours, and only then.
    expect(await scriptDue(app, s)).toBe(at + 3 * 3600_000);
    p.print = steady;
    await patrol(app, at + 3600_000);
    expect((await getMetric(app, id))!.take!.recent).toHaveLength(2);
    await patrol(app, at + 3 * 3600_000);
    expect((await getMetric(app, id))!.take!.recent.at(-1)!.missing).toBeUndefined();
    expect(await values(app, id)).toContainEqual([hole, 100]);
    // Everything is there: the next day at its hour.
    const next = (await nextTake(app, (await getMetric(app, id))!))!;
    expect(localStamp(next, app.config.timezone).slice(0, 16)).toBe(`${today(app, at + DAY)} 09:00`);
    expect(await agentRuns(app)).toEqual([]);
  });

  it("没跑成先自己重试，连着三次才叫 AI，同一个毛病只叫一次；一天还没好告诉本人一次，好了自动补上", async () => {
    const app = await testApp(), p = printing(steady), id = await bound(app), at = noon(app, 1);
    p.print = () => new Error("退出码 1：Error: login expired");
    for (let i = 0; i < TRIES; i++) {
      expect(await agentRuns(app)).toHaveLength(0);
      await patrol(app, at + i * 20 * 60_000);
    }
    expect(await getMetric(app, id)).toMatchObject({ lastError: expect.stringContaining("login expired"), take: { fails: TRIES } });
    const [r] = await agentRuns(app), task = String(r.input.task);
    expect(r.input.metricCollect).toEqual([id]);
    expect(task).toContain("login expired");
    expect(task).toContain("console.log('[]')");
    expect(task).not.toContain("到了采集时间");
    await run(app.db, "update runs set status = 'done' where id = ?", r.id);
    await patrol(app, at + 8 * 3600_000);
    expect(await agentRuns(app)).toHaveLength(1);
    expect(await told(app)).toEqual([]);
    for (const h of [27, 34]) await patrol(app, at + h * 3600_000);
    expect(await told(app)).toHaveLength(1);
    expect((await told(app))[0]).toMatchObject({ title: "指标一直没取到数：脚本「日报」", body: expect.stringContaining("提交次数") });
    // Mended code is tried at the next patrol, not hours later.
    p.print = steady;
    await saveProbe(app, { name: "日报", description: "按天给数", runtime: "node", code: "console.log('[ ]')" }, "owner");
    await patrol(app, at + 34 * 3600_000 + 900_000);
    const m = (await getMetric(app, id))!;
    expect(m.take).toMatchObject({ fails: 0 });
    expect(m.take!.trouble).toBeUndefined();
    expect(m.lastError).toBeUndefined();
    expect((await values(app, id)).at(-1)).toEqual([back(today(app, at + 34 * 3600_000), 1), 100]);
    expect(await agentRuns(app)).toHaveLength(1);
  });

  it("几个指标用同一个脚本、同时出问题，合成一次修", async () => {
    const app = await testApp(), p = printing(steady), id = await bound(app);
    const { metric: two } = await saveMetric(app, { name: "提交人数", unit: "人", schedule: "daily", script: { name: "日报", args: { 数: "人" } } }, OWNER);
    p.print = () => "<html>请登录</html>";
    await patrol(app, noon(app, 1));
    expect(await agentRuns(app)).toHaveLength(1);
    const task = String((await agentRuns(app))[0].input.task);
    expect(((await agentRuns(app))[0].input.metricCollect as string[]).sort()).toEqual([id, two.id].sort());
    expect(task.match(/脚本「日报」（node）/g)).toHaveLength(1);
    expect(task).toContain("请登录");
  });

  it("输出读不懂、分法变了都不写数，也不猜", async () => {
    const app = await testApp(), p = printing(steady), id = await bound(app), before = await values(app, id);
    const m = (await getMetric(app, id))!, w = await takeWindow(app, m, noon(app, 1)), at = noon(app, 1);
    const wrong = (out: unknown) => { const r = readOutput(m, JSON.stringify(out), w, at); return "trouble" in r ? r.trouble.text : ""; };
    expect(wrong({ rows: [] })).toContain("数组");
    expect(wrong([{ at: w.to, value: "12" }])).toContain("第 1 条");
    expect(wrong([{ at: w.to, value: 1, dim: { 端: "PC" } }])).toContain("第 1 条");
    expect(wrong([{ at: w.to, value: 1 }, { at: `${w.to}T00:00:00+08:00`, value: 2 }])).toContain("出现了两次");
    expect(wrong([{ at: "2099-01-01", value: 1 }])).toContain("还没到");
    // A day given as null has no number; a day before the window is not rewritten.
    expect(readOutput(m, JSON.stringify([{ at: w.to, value: null }, { at: "2020-01-01", value: 3 }]), w, at)).toMatchObject({ points: [] });
    p.print = (a) => daysOf(a).map((d) => ({ at: d, value: 60, dims: { 端: "PC" } }));
    await patrol(app, at);
    expect((await getMetric(app, id))!.take!.trouble).toMatchObject({ kind: "dims" });
    expect(await values(app, id)).toEqual(before);
    expect(await agentRuns(app)).toHaveLength(1);
  });

  it("一直没有新数的来源算出了问题", async () => {
    const app = await testApp(), p = printing(steady), id = await bound(app);
    p.print = () => [];
    await patrol(app, noon(app, 2));
    expect((await getMetric(app, id))!.take!.trouble).toBeUndefined();
    await patrol(app, noon(app, 6));
    expect((await getMetric(app, id))!.take!.trouble).toMatchObject({ kind: "stale" });
    expect(await agentRuns(app)).toHaveLength(1);
  });

  it("和已有的数对不上就不绑，说清差在哪；确认脚本对以后按脚本的来，同一天不会变成两个点", async () => {
    const app = await testApp();
    printing(steady);
    await save(app);
    const m = await defineMetric(app, { name: "提交次数", unit: "次", query: "看板上的提交次数", schedule: "daily" });
    const yesterday = back(today(app), 1);
    await recordPoints(app, m.id, Array.from({ length: 8 }, (_, i) => ({ at: `${back(yesterday, i)}T00:00:00+08:00`, value: 340 })));
    const ask = { id: m.id, name: m.name, script: { name: "日报" } };
    await expect(saveMetric(app, ask, OWNER)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("原来 340次，脚本给 100次") });
    expect((await getMetric(app, m.id))!.script).toBeUndefined();
    await saveMetric(app, { ...ask, acceptDiff: true }, OWNER);
    const points = await metricPoints(app, m.id);
    expect(points).toHaveLength(14);
    expect(points.every((p) => p.value === 100)).toBe(true);
    expect(new Set(points.map((p) => p.at.slice(0, 10))).size).toBe(14);
    // An agent writing the same day as a plain date still means that day.
    await recordPoints(app, m.id, [{ at: yesterday, value: 101 }]);
    expect(await metricPoints(app, m.id)).toHaveLength(14);
  });

  it("脚本等本人保存时先按查法取，保存后换成脚本；库里没了又没有查法就说明", async () => {
    const app = await testApp(), p = printing(steady);
    vi.spyOn(wakeScripts()!, "proposed").mockReturnValue(true);
    const { metric, note } = await saveMetric(app, { name: "提交次数", unit: "次", query: "日报里的提交次数", schedule: "daily", script: { name: "日报" } }, OWNER);
    expect(note).toContain("等本人保存");
    await patrol(app, noon(app));
    expect(String((await agentRuns(app))[0].input.task)).toContain("日报里的提交次数");
    await run(app.db, "update runs set status = 'done'");
    await save(app);
    await patrol(app, noon(app) + 900_000);
    expect((await getMetric(app, metric.id))!.take!.recent).toHaveLength(1);
    expect(await agentRuns(app)).toHaveLength(1);
    vi.mocked(wakeScripts()!.proposed).mockReturnValue(false);
    const only = await saveMetric(app, { name: "只有脚本", unit: "次", schedule: "daily", script: { name: "日报" } }, OWNER);
    p.print = () => new Error("退出码 1");
    for (let i = 0; i < TRIES; i++) await patrol(app, noon(app, 1) + i * 20 * 60_000);
    await run(app.db, "update runs set status = 'done'");
    expect(await agentRuns(app)).toHaveLength(2);
    await deleteProbe(app, "日报", "owner");
    p.print = steady;
    await patrol(app, noon(app, 2) + 3600_000);
    expect((await getMetric(app, only.metric.id))!.lastError).toBe("预查库里没有脚本「日报」了");
    // The one with a query goes back to an agent, its old trouble with it.
    expect((await getMetric(app, metric.id))!.lastError).toBeUndefined();
    const task = String((await agentRuns(app))[0].input.task);
    expect(task).toContain("日报里的提交次数");
    expect(task).toContain("脚本没了");
    expect(task).not.toContain("没跑成");
  });

  it("脚本只替本人跑：成员绑不上、改不了它的文字，也看不到参数和报错", async () => {
    const app = await testApp();
    const p = printing(steady);
    await createSpace(app, { id: "project", name: "示例项目" });
    await createUser(app, { id: "editor", name: "编辑" });
    await addMember(app, "project", "editor", "editor");
    const id = await bound(app, { spaceId: "project", script: { name: "日报", args: { 表: "内部表" } } });
    const by = { by: "owner" as const, userId: "editor" };
    await expect(saveMetric(app, { name: "成员的", unit: "次", spaceId: "project", schedule: "daily", script: { name: "日报" } }, by)).rejects.toMatchObject({ status: 403 });
    await expect(() => defineMetric(app, { id, name: "提交次数", query: "改成别的" }, by)).rejects.toThrow("由本人改");
    p.print = () => "内部报错";
    await takeByScript(app, id, noon(app, 1));
    const { startServer } = await import("../../../src/app/http/server.ts");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const mine = (await server.inject(`/api/metrics/${id}`)).json();
      expect(mine.metric).toMatchObject({ script: { args: { 表: "内部表" } }, scriptState: "ready", take: { trouble: { kind: "output" } } });
      expect(mine.metric.take.recent.at(-1).words).toContain("内部报错");
      expect((await server.inject("/api/metrics/scripts")).json()).toEqual([{ name: "日报", description: "按天给数" }]);
      p.print = steady;
      expect((await server.inject({ method: "POST", url: `/api/metrics/${id}/take` })).json()).toMatchObject({ ok: true, words: expect.any(String) });
      p.print = () => "内部报错";
      await takeByScript(app, id, noon(app, 1));
      const headers = { authorization: "Bearer " + await createApiToken(app, "editor", "测试") };
      const theirs = await server.inject({ url: `/api/metrics/${id}`, headers });
      expect(theirs.json().metric).toMatchObject({ script: { name: "日报" }, lastError: "脚本没取成" });
      expect(theirs.body).not.toMatch(/内部表|内部报错/);
      const list = await server.inject({ url: "/api/metrics", headers });
      expect(list.body).toContain(id);
      expect(list.body).not.toMatch(/内部表|内部报错/);
      expect((await server.inject({ url: "/api/metrics/scripts", headers })).json()).toEqual([]);
      expect((await server.inject({ method: "POST", url: `/api/metrics/${id}/take`, headers })).statusCode).toBe(403);
      const off = await server.inject({ method: "PUT", url: `/api/metrics/${id}`, payload: { script: null } });
      expect(off.json().script).toBeUndefined();
      expect(await getMetric(app, id)).toMatchObject({ query: "日报里的提交次数" });
    } finally { await server.close(); }
  });
});

describe("数变了", () => {
  const jumpy: Print = (a) => daysOf(a).map((at, i, all) => ({ at, value: i === all.length - 1 ? 20 : 100 }));

  it("默认先叫 AI 看一眼：记进事项，不直接通知本人；那一轮没做成才由宿主告诉", async () => {
    const app = await testApp(), p = printing(steady);
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "表单改版" } as never, "user");
    const id = await bound(app, { itemId: item.id });
    p.print = jumpy;
    await patrol(app, noon(app, 1));
    expect(await told(app)).toEqual([]);
    expect(await one(app.db, "select 1 from item_events where item_id = ? and text like '指标变化%'", item.id)).toBeTruthy();
    const [r] = await agentRuns(app);
    expect(String(r.input.task)).toContain("还没告诉本人");
    expect(String(r.input.task)).toContain("提交次数：20次（基线 100次，-80%）");
    await run(app.db, "update runs set status = 'failed' where id = ?", r.id);
    await patrol(app, noon(app, 1) + 900_000);
    expect(await told(app)).toHaveLength(1);
    expect((await getMetric(app, id))!.take!.jump).toBeUndefined();
    expect(await agentRuns(app)).toHaveLength(1);
  });

  it("看过就算完；选了直接告诉的不叫 AI", async () => {
    const app = await testApp(), p = printing(steady);
    const id = await bound(app), plain = (await saveMetric(app, { name: "提交人数", unit: "人", schedule: "daily", script: { name: "日报", on_change: "tell" } }, OWNER)).metric;
    p.print = jumpy;
    await patrol(app, noon(app, 1));
    expect((await told(app)).map((x) => x.title)).toEqual(["指标「提交人数」有变化"]);
    expect((await agentRuns(app)).map((r) => r.input.metricCollect)).toEqual([[id]]);
    await run(app.db, "update runs set status = 'done'");
    await patrol(app, noon(app, 1) + 900_000);
    expect([(await getMetric(app, id))!.take!.jump, (await getMetric(app, plain.id))!.take!.jump]).toEqual([undefined, undefined]);
    expect(await told(app)).toHaveLength(1);
  });

  it("同一次越过门槛只告诉一次，回去再越过算新的；基线是 0 也会提醒，零星的不会反复提醒", async () => {
    const app = await testApp(), day = (n: number) => back(today(app), n);
    const m = await defineMetric(app, { name: "报错数", unit: "次", query: "监控", direction: "down-good" });
    for (let i = 20; i > 13; i--) await recordPoints(app, m.id, [{ at: day(i), value: 0 }]);
    const [c] = await recordPoints(app, m.id, [{ at: day(13), value: 3 }]);
    expect(c).toMatchObject({ fresh: true, change: { base: 0, rel: null, flagged: true, good: false } });
    expect(await told(app)).toHaveLength(1);
    // The same day again, the day after as high, then quiet, then a blip no higher than the last.
    expect((await recordPoints(app, m.id, [{ at: day(13), value: 3 }]))[0].fresh).toBe(false);
    await recordPoints(app, m.id, [{ at: day(12), value: 0 }]);
    expect((await recordPoints(app, m.id, [{ at: day(11), value: 3 }]))[0].change!.flagged).toBe(false);
    expect((await recordPoints(app, m.id, [{ at: day(10), value: 9 }]))[0].fresh).toBe(true);
    const base = async (value: number) => changeOf({ ...(await getMetric(app, m.id))!, baseline: 10 } as Metric, [{ value }]);
    expect(await base(12)).toMatchObject({ flagged: false });
    expect(await base(14)).toMatchObject({ flagged: true, good: false });
  });
});

it("没取到的日子在图上空着，不画成 0；omem 自己的计数没有就是 0", async () => {
  const app = await testApp();
  const m = { ...await defineMetric(app, { name: "次数", unit: "次", query: "看板", schedule: "daily" }), view: { kind: "bar" as const } };
  const p = (at: string, value: number, side: string) => ({ at, value, dims: { 端: side }, note: null, runId: null });
  const t = metricTable(m, [p("2026-01-05", 3, "PC"), p("2026-01-05", 4, "App"), p("2026-01-06", 5, "PC"), p("2026-01-08", 6, "PC"), p("2026-01-08", 7, "App")]);
  expect(t).toEqual({ labels: ["01-05", "01-06", "01-07", "01-08"], series: [{ name: "PC", values: [3, 5, null, 6] }, { name: "App", values: [4, null, null, 7] }] });
  expect(metricCharts(m, t).chart.series[1].values).toEqual([4, null, null, 7]);
  expect(metricCharts({ ...m, view: { kind: "compare", ratio: true } }, t).charts[1].series[0].values[2]).toBeNull();
  expect(metricCharts({ ...m, source: "omem" }, t).chart.series[1].values).toEqual([4, 0, 0, 7]);
});

it("取得稳的指标，一天最多请 AI 提一个脚本，同一个一个月内不再提", async () => {
  const app = await testApp(), day = (n: number) => back(today(app), n);
  const ids: string[] = [];
  for (const [name, n] of [["提交次数", 6], ["提交人数", 9], ["刚开始的", 2]] as const) {
    const m = await defineMetric(app, { name, unit: "次", query: "看板", schedule: "daily" });
    ids.push(m.id);
    await recordPoints(app, m.id, Array.from({ length: n }, (_, i) => ({ at: day(i + 1), value: 100 })), "r-old");
  }
  const round = async (n: number) => {
    await collectDue(app, noon(app, n));
    const r = (await agentRuns(app))[0], t = String(r.input.task);
    await run(app.db, "update runs set status = 'done'");
    return /「([^」]+)」每次都是同样的查询/.exec(t)?.[1] ?? null;
  };
  expect(await round(2)).toBe("提交人数");
  expect(await round(3)).toBe("提交次数");
  expect(await round(5)).toBeNull();
  expect((await getMetric(app, ids[1]))!.scriptAskedAt).toBeTruthy();
});
