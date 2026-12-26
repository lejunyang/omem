import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all } from "../../../src/core/db.ts";
import { localStamp } from "../../../src/core/util.ts";
import { collectDue, scriptTakes } from "../../../src/context/metrics/collect.ts";
import { flaggedMetrics } from "../../../src/context/metrics/flagged.ts";
import { changeOf, defineMetric, getMetric, metricCharts, metricPoints, metricTable, metricText, recordPoints } from "../../../src/context/metrics/metrics.ts";
import { saveMetric } from "../../../src/context/metrics/script-take.ts";
import { trialThreshold } from "../../../src/context/metrics/trial.ts";
import { wakeScripts, type ScriptArgs } from "../../../src/kernel/runs/script-watch.ts";
import { listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { testApp } from "../../helpers.ts";

const DAY = 86400_000, OWNER = { by: "owner" as const, userId: "owner" };
type App = Awaited<ReturnType<typeof testApp>>;
const today = (app: App, at = Date.now()) => localStamp(at, app.config.timezone).slice(0, 10);
const back = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);
const told = (app: App) => all<{ body: string }>(app.db, "select body from notifications where title like '指标%'");
const values = async (app: App, id: string) => (await metricPoints(app, id)).map((p) => [p.at, p.value]);
const tool = async (app: App) => (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
const visits = (app: App, over: Record<string, unknown> = {}) => defineMetric(app, { name: "访问次数", unit: "次", query: "看板", schedule: "daily", ...over });
/** A month of days, `n` back from yesterday first. */
const fill = async (app: App, id: string, figures: number[], end = 1) => { for (const [i, value] of figures.entries()) await recordPoints(app, id, [{ at: back(today(app), figures.length - 1 - i + end), value }]); };

afterEach(async () => { vi.restoreAllMocks(); await new Promise<void>((r) => setImmediate(r)); });

describe("改门槛先试算", () => {
  const MONTH = [100, 101, 99, 130, 100, 100, 170, 175, 100, 60, 98, 100, 120, 90, 100, 104, 0, 100, 100, 240, 250, 100, 100, 99, 101, 100, 128, 100, 100, 71];

  it.each([[0.2, undefined], [0.3, undefined], [0.5, undefined], [0.3, 60], [1, 100]])("门槛 %s、基准 %s：和真的用它录一遍，提醒的次数和日子一样", async (threshold, baseline) => {
    const app = await testApp(), m = await visits(app, { threshold: 0.9 });
    await fill(app, m.id, MONTH);
    const twin = await visits(app, { name: "同样的数", threshold, ...(baseline ? { baseline } : {}) }), days: string[] = [];
    let n = (await told(app)).length;
    for (const p of await metricPoints(app, m.id)) {
      await recordPoints(app, twin.id, [{ at: p.at, value: p.value }]);
      if ((await told(app)).length > n) days.push(p.at);
      n = (await told(app)).length;
    }
    const t = await trialThreshold(app, (await getMetric(app, m.id))!, { threshold, baseline });
    const since = new Date(Date.now() - 30 * DAY).toISOString();
    expect(t).toMatchObject({ next: days.filter((d) => d >= since), days: (await metricPoints(app, m.id)).filter((p) => p.at >= since).length });
    expect(t.days).toBeGreaterThan(28);
    expect(t.now).toEqual((await trialThreshold(app, (await getMetric(app, m.id))!, { threshold: 0.9, baseline: undefined })).next);
  });

  it("同批的日期和零点合并成一个日值，不同维度各保留自己的值，试算只提醒一次", async () => {
    const app = await testApp(), m = await visits(app, { baseline: 100, threshold: 0.5 });
    onTestFinished(() => app.db.close());
    const day = back(today(app), 1), midnight = `${day}T00:00:00+08:00`;
    const pc = { 端: "电脑" }, mobile = { 端: "手机" };
    await recordPoints(app, m.id, [
      { at: day, value: 100, dims: pc }, { at: midnight, value: 180, dims: pc },
      { at: midnight, value: 170, dims: mobile }, { at: day, value: 160, dims: mobile },
    ]);
    expect(await values(app, m.id)).toEqual([[day, 180], [midnight, 160]]);
    expect(await trialThreshold(app, m, { threshold: 0.5, baseline: 100 })).toEqual({ now: [day], next: [day], days: 1 });
    await recordPoints(app, m.id, [{ at: day, value: 155, dims: mobile }]);
    expect(await values(app, m.id)).toEqual([[day, 180], [midnight, 155]]);
  });

  it("助手改的时候回答里带上；分几组的同一天算一次；接口给网页边改边看", async () => {
    const app = await testApp(), m = await visits(app), yesterday = back(today(app), 1);
    for (let i = 12; i >= 0; i--) await recordPoints(app, m.id, ["PC", "App"].map((端) => ({ at: back(yesterday, i), value: i === 3 ? 125 : 100, dims: { 端 } })));
    const day = back(yesterday, 3).slice(5);
    const r = await callTool(await tool(app), "metric_define", { id: m.id, name: m.name, threshold: 0.2 });
    expect(r.text).toContain(`试算：按近 30 天里有数的 13 天，新门槛会提醒 1 次（${day}）；原来的门槛一次都不会。`);
    expect((await callTool(await tool(app), "metric_define", { id: m.id, name: m.name, threshold: 0.2, why: "看改版以后" })).text).not.toContain("试算");
    const { startServer } = await import("../../../src/app/http/server.ts");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const at = back(yesterday, 3), all13 = back(yesterday, 12);
      expect((await server.inject(`/api/metrics/${m.id}/trial?threshold=0.5&baseline=`)).json()).toEqual({ now: [at], next: [], days: 13 });
      expect((await server.inject(`/api/metrics/${m.id}/trial?threshold=0.5&baseline=50`)).json()).toMatchObject({ next: [all13] });
    } finally { await server.close(); }
  });
});

describe("口径变了", () => {
  it("换单位先问是写法还是口径；口径变了，以前的数留着，不参与基准，也不触发越线，图上有分界", async () => {
    const app = await testApp(), m = await visits(app, { baseline: 100, view: { kind: "compare" as const, ratio: true } }), yesterday = back(today(app), 1);
    await fill(app, m.id, Array.from({ length: 10 }, () => 100));
    const ask = await callTool(await tool(app), "metric_define", { id: m.id, name: m.name, unit: "万次" });
    expect(ask).toMatchObject({ isError: true, text: expect.stringContaining("单位从「次」改成「万次」") });
    expect((await getMetric(app, m.id))!.unit).toBe("次");
    expect((await saveMetric(app, { id: m.id, name: m.name, unit: "次数", acceptDiff: true }, OWNER)).metric).toMatchObject({ unit: "次数", baseline: 100 });
    expect((await getMetric(app, m.id))!.changedBasis).toBeUndefined();

    const r = await callTool(await tool(app), "metric_define", { id: m.id, name: m.name, unit: "万次", basis_changed: true });
    expect(r.text).toContain(`口径从 ${today(app)} 起算新的`);
    expect(await getMetric(app, m.id)).toMatchObject({ unit: "万次", changedBasis: [{ day: today(app), note: "以前的单位是「次数」" }] });
    expect((await getMetric(app, m.id))!.baseline).toBeUndefined();
    const now = Date.now(), n = (await told(app)).length;
    // A tenth of a thousandth of what it was, and nobody hears of it; a late figure of the old days changes nothing either.
    expect((await recordPoints(app, m.id, [{ at: today(app), value: 0.01 }]))[0]).toMatchObject({ fresh: false, change: { base: null, flagged: false } });
    expect(await recordPoints(app, m.id, [{ at: yesterday, value: 130 }])).toMatchObject([{ fresh: false, change: { value: 0.01, base: null } }]);
    for (let i = 1; i <= 4; i++) await recordPoints(app, m.id, [{ at: back(today(app), -i), value: 0.01 }]);
    expect(await told(app)).toHaveLength(n);
    expect(await flaggedMetrics(app, new Date(now - 1000).toISOString())).toEqual([]);
    const [c] = await recordPoints(app, m.id, [{ at: back(today(app), -5), value: 0.02 }]);
    expect(c).toMatchObject({ fresh: true, change: { base: 0.01 } });
    expect(await told(app)).toHaveLength(n + 1);

    const points = await metricPoints(app, m.id), t = metricTable((await getMetric(app, m.id))!, points);
    expect(points).toHaveLength(16);
    expect(t.marks).toEqual([{ label: today(app).slice(5), text: "口径变了" }]);
    expect(metricCharts((await getMetric(app, m.id))!, t).chart.marks).toEqual(t.marks);
    expect((await trialThreshold(app, (await getMetric(app, m.id))!, { threshold: 0.2, baseline: undefined }, now + 6 * DAY)).next).toEqual([back(today(app), -5)]);
    const text = await metricText(app, m.id);
    expect(text).toContain(`口径 ${today(app)} 起变了（以前的单位是「次数」）`);
    expect(text).not.toContain("100万次");
  });

  it("没写过单位、还没有数的，换单位不问", async () => {
    const app = await testApp(), blank = await visits(app, { unit: "" }), empty = await visits(app, { name: "还没有数" });
    await recordPoints(app, blank.id, [{ value: 1 }]);
    expect((await saveMetric(app, { id: blank.id, name: blank.name, unit: "次" }, OWNER)).metric.unit).toBe("次");
    expect((await saveMetric(app, { id: empty.id, name: empty.name, unit: "万次" }, OWNER)).metric.unit).toBe("万次");
  });

  it("记的是当时的时间、按小时的，也从改的那一刻分开", async () => {
    const app = await testApp(), m = await visits(app), hourly = await visits(app, { name: "每小时", schedule: "hourly" }), hour = (n: number) => new Date(Date.now() - n * 3600_000).toISOString().slice(0, 13) + ":00:00.000Z";
    for (let i = 5; i >= 0; i--) { await recordPoints(app, m.id, [{ at: new Date(Date.now() - i * DAY - 1000).toISOString(), value: 100 }]); await recordPoints(app, hourly.id, [{ at: hour(i), value: 100 }]); }
    for (const x of [m, hourly]) await saveMetric(app, { id: x.id, name: x.name, unit: "万次", basisChanged: true }, OWNER);
    // The same day again, in the new unit.
    expect((await recordPoints(app, m.id, [{ value: 0.01 }]))[0]).toMatchObject({ fresh: false, change: { base: null } });
    expect(await recordPoints(app, hourly.id, [{ at: hour(0), value: 0.01 }])).toEqual([]);
    expect((await recordPoints(app, hourly.id, [{ at: hour(-1), value: 0.01 }]))[0]).toMatchObject({ change: { base: null } });
  });

  describe("脚本和已有的数对不上", () => {
    const daysOf = (a: ScriptArgs) => { const out: string[] = []; for (let d = String(a.from); d <= String(a.to); d = back(d, -1)) out.push(d); return out; };
    const printing = (value: number) => {
      const now = { value };
      vi.spyOn(wakeScripts()!, "tryOnce").mockImplementation(async (_a, _n, args) => ({ ok: true, output: JSON.stringify(daysOf(args).map((at) => ({ at, value: now.value }))), ms: 5, runId: "r-test" }));
      return now;
    };
    const save = (app: App, code = "console.log('[]')") => saveProbe(app, { name: "日报", description: "按天给数", runtime: "node", code }, "owner");
    const noon = (app: App, n: number) => { const at = Date.now() + n * DAY, [h, m] = localStamp(at, app.config.timezone).slice(11, 16).split(":").map(Number); return at + (12 * 60 - h * 60 - m) * 60_000; };
    const patrol = async (app: App, at: number) => { await collectDue(app, at); await scriptTakes(app); };

    it("绑的时候说是口径变了：以前的数一个不动，之后取的从新的一天记起，不重新对账", async () => {
      const app = await testApp(), m = await visits(app), yesterday = back(today(app), 1);
      printing(40);
      await save(app);
      await fill(app, m.id, Array.from({ length: 10 }, () => 100));
      const before = await values(app, m.id), ask = { id: m.id, name: m.name, script: { name: "日报" } };
      await expect(saveMetric(app, ask, OWNER)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("只是口径变了") });
      const { note, metric } = await saveMetric(app, { ...ask, basisChanged: true }, OWNER);
      expect(note).toContain(`口径从 ${today(app)} 起算新的`);
      expect(metric.changedBasis).toEqual([{ at: expect.any(String), day: today(app), note: "以前是另一种算法" }]);
      expect(await values(app, m.id)).toEqual(before);
      for (const n of [1, 2, 3]) await patrol(app, noon(app, n));
      expect(await values(app, m.id)).toEqual([...before, ...[0, -1, -2].map((n) => [back(today(app), n), 40])]);
      expect((await getMetric(app, m.id))!.take).toMatchObject({ fails: 0, recent: expect.any(Array) });
      expect((await getMetric(app, m.id))!.take!.recent.at(-1)!.missing).toBeUndefined();
      expect((await getMetric(app, m.id))!.take!.trouble).toBeUndefined();
      expect(await told(app)).toEqual([]);
      expect(await listRuns(app, { kind: "agent" })).toEqual([]);
      expect(before.at(-1)![0]).toBe(yesterday);
    });

    it("换了代码以后对不上：叫来看的 AI 能定，也能在页面上点；漏掉的日子按新的补", async () => {
      const app = await testApp(), p = printing(100);
      await save(app);
      const { metric: m } = await saveMetric(app, { name: "访问次数", unit: "次", schedule: "daily", script: { name: "日报" } }, OWNER);
      await patrol(app, noon(app, 1));
      p.value = 40;
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
      await save(app, "console.log('[ ]')");
      vi.useRealTimers();
      await patrol(app, noon(app, 3));
      expect((await getMetric(app, m.id))!.take!.trouble).toMatchObject({ kind: "differs" });
      expect(String((await listRuns(app, { kind: "agent" }))[0].input.task)).toContain("basis_changed: true");
      const before = await values(app, m.id);
      const { startServer } = await import("../../../src/app/http/server.ts");
      const server = await startServer(app, { port: 0, quiet: true });
      try {
        const r = await server.inject({ method: "PUT", url: `/api/metrics/${m.id}`, payload: { script: { name: "日报" }, basisChanged: true } });
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json().changedBasis).toHaveLength(1);
        expect(r.json().take.trouble).toBeUndefined();
      } finally { await server.close(); }
      await patrol(app, noon(app, 4));
      const fresh = (await values(app, m.id)).slice(before.length);
      expect((await values(app, m.id)).slice(0, before.length)).toEqual(before);
      expect(fresh.map(([, v]) => v)).toEqual([40, 40, 40]);
      expect(changeOf((await getMetric(app, m.id))!, [{ value: 40 }])).toMatchObject({ base: null });
      expect(await told(app)).toEqual([]);
    });
  });
});
