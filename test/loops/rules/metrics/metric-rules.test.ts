import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { localStamp } from "../../../../src/core/util.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { collectDue, scriptTakes } from "../../../../src/context/metrics/collect.ts";
import { defineMetric, recordPoints } from "../../../../src/context/metrics/metrics.ts";
import { saveMetric } from "../../../../src/context/metrics/script-take.ts";
import { createRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import * as models from "../../../../src/kernel/agent/backends/oneshot.ts";
import { wakeScripts } from "../../../../src/kernel/runs/script-watch.ts";
import { saveProbe } from "../../../../src/loops/rules/probes/probes.ts";
import { listFirings, saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

const DAY = 86400_000;
type App = Awaited<ReturnType<typeof testApp>>;
let app: App;
/** The day `n` days ago, as a daily figure is dated. */
const day = (n: number) => localStamp(Date.now() - n * DAY, app.config.timezone).slice(0, 10);
const rule = (types: string[], extra: Record<string, unknown> = {}) =>
  saveRule(app, { name: "指标异常", description: "指标越线时处理", enabled: true, trigger: { event: "omem", omemTypes: types }, judge: "code", actions: [{ type: "notify" }], ...extra } as never, "user", OWNER);
const fired = async (id: string) => (await listFirings(app, id)).reverse().map((f) => f.summary);
/** The metric's own reminders. */
const told = async () => (await all<{ body: string }>(app.db, "select body from notifications where title like '指标「%'")).map((n) => n.body);
const metric = (over: Record<string, unknown> = {}) => defineMetric(app, { name: "报错率", unit: "%", query: "监控看板", schedule: "daily", baseline: 10, threshold: 0.5, direction: "down-good", ...over }, { by: "owner", userId: OWNER });
const note = (id: string, n: number, value: number, dims?: Record<string, string>) => recordPoints(app, id, [{ at: day(n), value, dims }]);

beforeEach(async () => { app = await testApp(); });
afterEach(async () => { vi.restoreAllMocks(); await new Promise<void>((r) => setImmediate(r)); });

describe("指标越线触发规则", () => {
  it("越线触发一次，一直在外面不再触发，回到门槛内触发，再越线又触发；事件带着数和日期", async () => {
    const m = await metric(), out = await rule(["metric.crossed"]), back = await rule(["metric.back"], { name: "恢复" });
    await note(m.id, 9, 10);
    expect(await fired(out.id)).toEqual([]);
    for (const [n, v] of [[8, 16], [7, 18], [6, 30]]) await note(m.id, n, v);
    expect(await fired(out.id)).toHaveLength(1);
    expect((await fired(out.id))[0]).toContain(`工作指标越过门槛：报错率：16%（基线 10%，+60%），变差；${day(8)} 的数`);
    expect(await fired(back.id)).toEqual([]);
    await note(m.id, 5, 11);
    expect(await fired(back.id)).toEqual([expect.stringContaining(`工作指标回到门槛内：报错率：11%（基线 10%，+10%），之前偏高；${day(5)} 的数`)]);
    await note(m.id, 4, 10);
    await note(m.id, 3, 2);
    expect(await fired(out.id)).toHaveLength(2);
    expect((await fired(out.id))[1]).toContain("向好");
    // Straight over to the other side is another crossing, not a recovery.
    await note(m.id, 2, 40);
    expect(await fired(out.id)).toHaveLength(3);
    expect(await fired(back.id)).toHaveLength(1);
  });

  it("每个字段都能当条件", async () => {
    const item = await upsertItem(app, undefined, { title: "示例商城退款", spaceId: "personal", userId: OWNER }, "user");
    const m = await metric({ itemId: item.id });
    const leaf = (field: string, op: string, value: string) => ({ field: `omem.${field}`, op, value });
    const right = [leaf("title", "equals", "报错率"), leaf("kind", "equals", "worse"), leaf("side", "equals", "up"), leaf("value", "gte", "16"), leaf("usual", "lte", "10"), leaf("change", "gte", "60"),
      leaf("dims", "contains", "平台=新"), leaf("day", "equals", day(1)), leaf("space", "equals", "personal"), leaf("item", "contains", "退款"), leaf("type", "equals", "metric.crossed")];
    const both = await rule(["metric.crossed"], { conditions: { all: right } });
    const wrong = await seqMap([leaf("change", "gte", "61"), leaf("kind", "equals", "better"), leaf("dims", "contains", "平台=旧")], (c) => rule(["metric.crossed"], { conditions: c }));
    await note(m.id, 1, 16, { 平台: "新", 端: "PC" });
    expect(await fired(both.id)).toHaveLength(1);
    expect(await seqMap(wrong, async (r) => (await fired(r.id)).length)).toEqual([0, 0, 0]);
  });

  it("同一次越线只触发一次；不同维度各算各的；补漏、改旧数、提议的和暂停的不触发", async () => {
    const m = await metric(), out = await rule(["metric.crossed", "metric.back"]);
    await note(m.id, 5, 10);
    await note(m.id, 3, 20, { 端: "PC" });
    await note(m.id, 3, 25, { 端: "手机" });
    expect(await fired(out.id)).toHaveLength(2);
    // The same figure once more, put right, and put wrong again.
    await note(m.id, 3, 20, { 端: "PC" });
    await note(m.id, 3, 10, { 端: "PC" });
    await note(m.id, 3, 20, { 端: "PC" });
    // A day that was missing, and one long past.
    await note(m.id, 4, 90, { 端: "PC" });
    await note(m.id, 20, 90);
    expect(await fired(out.id)).toHaveLength(2);
    for (const status of ["paused", "proposed"]) {
      await run(app.db, "update metrics set status = ? where id = ?", status, m.id);
      await note(m.id, 1, 90, { 端: status });
    }
    expect(await fired(out.id)).toHaveLength(2);
  });

  it("数没变、平时的数跟上来了，不算恢复", async () => {
    const m = await metric({ baseline: undefined }), back = await rule(["metric.back"]);
    for (let n = 20; n > 13; n--) await note(m.id, n, 10);
    for (let n = 13; n > 6; n--) await note(m.id, n, 30);
    expect(await fired(back.id)).toEqual([]);
    expect(await told()).toHaveLength(1);
  });

  it("规则处理了的越线不另外提醒本人；没匹配上、只查了一下或判断为否的照常提醒", async () => {
    const m = await metric(), r = await rule(["metric.crossed"], { conditions: { field: "omem.value", op: "gte", value: "50" } });
    await note(m.id, 9, 16);
    expect(await fired(r.id)).toEqual([]);
    expect(await told()).toEqual([expect.stringContaining("16%")]);
    await note(m.id, 8, 10);
    // Two at once: the one a rule took is left out of the reminder of the other.
    await recordPoints(app, m.id, [{ at: day(7), value: 60, dims: { 端: "PC" } }, { at: day(7), value: 20, dims: { 端: "手机" } }]);
    expect(await fired(r.id)).toHaveLength(1);
    expect(await told()).toHaveLength(2);
    expect((await told())[1]).toContain("端=手机");
    expect((await told())[1]).not.toContain("端=PC");

    await run(app.db, "update rules set enabled = 0");
    const asks = await rule(["metric.crossed"], { actions: [{ type: "check", question: "是发布引起的吗" }, { type: "notify" }] });
    vi.spyOn(models, "askModel").mockResolvedValue('{"yes": false, "reason": "没有发布"}');
    await note(m.id, 6, 70);
    expect(await listFirings(app, asks.id)).toHaveLength(1);
    expect(await told()).toHaveLength(3);
  });

  it("记数的工具写明由规则处理；规则叫起的 Agent 记的数不再叫醒规则", async () => {
    const m = await metric(), r = await rule(["metric.crossed"]);
    const as = async (runId: string) => (await toolContextForToken(app, issueToolToken({ userId: OWNER, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    const mine = await createRun(app, { kind: "agent", userId: OWNER, spaceId: "personal", title: "取数", input: {} });
    const record = async (runId: string, n: number, value: number) => (await callTool(await as(runId), "metric_record", { metric: m.id, points: [{ at: day(n), value }] })).text;
    expect(await record(mine.id, 9, 30)).toContain("已由本人的规则处理，没有另外提醒");
    expect(await told()).toEqual([]);
    await record(mine.id, 8, 10);
    const its = await createRun(app, { kind: "agent", userId: OWNER, spaceId: "personal", title: "查原因", input: { rule: { id: r.id } } });
    expect(await record(its.id, 7, 30)).toContain("超过门槛，已告诉本人");
    expect(await fired(r.id)).toHaveLength(1);
  });

  it("脚本取的数：规则接手了就不再叫 AI 看一眼，没有接手的照旧", async () => {
    let value = 100;
    vi.spyOn(wakeScripts()!, "tryOnce").mockImplementation(async (_app, _name, args) => {
      const out: unknown[] = [];
      for (let at = Date.parse(String(args.from)); at <= Date.parse(String(args.to)); at += DAY) out.push({ at: new Date(at).toISOString().slice(0, 10), value });
      return { ok: true, output: JSON.stringify(out), ms: 1, runId: "r-test" };
    });
    await saveProbe(app, { name: "日报", description: "按天给数", runtime: "node", code: "console.log('[]')" }, OWNER);
    const add = async (name: string) => (await saveMetric(app, { name, unit: "次", query: "日报", schedule: "daily", baseline: 100, script: { name: "日报" } }, { by: "owner", userId: OWNER })).metric;
    await add("提交次数");
    await add("打开次数");
    const r = await rule(["metric.crossed"], { conditions: { field: "omem.title", op: "equals", value: "提交次数" } });
    value = 10;
    const at = Date.now() + 2 * DAY;
    await collectDue(app, at);
    await scriptTakes(app);
    expect(await fired(r.id)).toHaveLength(1);
    const looks = await listRuns(app, { kind: "agent" });
    expect(looks).toHaveLength(1);
    expect(JSON.stringify(looks[0].input)).toContain("打开次数");
    expect(JSON.stringify(looks[0].input)).not.toContain("提交次数");
  });

  it("看不到这个指标的人，他的规则不触发；限定空间的规则只看自己空间的", async () => {
    const xiaolin = await createUser(app, { name: "小林" }), theirs = personalSpaceId(xiaolin.id);
    await createSpace(app, { id: "shop", name: "示例商城" });
    const all = await rule(["metric.crossed"]), shop = await rule(["metric.crossed"], { spaceId: "shop" });
    const m = await defineMetric(app, { name: "个人指标", unit: "次", query: "自己的看板", schedule: "daily", baseline: 10, spaceId: theirs }, { by: "owner", userId: xiaolin.id });
    app.config.members.ownerSeesPersonal = false;
    await note(m.id, 3, 40);
    expect([await fired(all.id), await fired(shop.id)]).toEqual([[], []]);
    app.config.members.ownerSeesPersonal = true;
    await note(m.id, 2, 10);
    await note(m.id, 1, 40);
    expect([(await fired(all.id)).length, (await fired(shop.id)).length]).toEqual([1, 0]);
    const inShop = await metric({ name: "商城报错率", spaceId: "shop" });
    await note(inShop.id, 1, 40);
    expect([(await fired(all.id)).length, (await fired(shop.id)).length]).toEqual([2, 1]);
  });

  it("能改规则的成员，在触发记录里也只看到自己能看的指标", async () => {
    await createSpace(app, { id: "shop", name: "示例商城" });
    await createSpace(app, { id: "other", name: "项目 A" });
    const xiaolin = await createUser(app, { name: "小林" });
    await addMember(app, "shop", xiaolin.id, "editor");
    for (const capability of ["rules.view", "rules.edit"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow','','owner')", xiaolin.id, capability);
    const r = await rule(["metric.crossed"]);
    await note((await metric({ name: "商城报错率", spaceId: "shop" })).id, 1, 40);
    await note((await metric({ name: "别处报错率", spaceId: "other" })).id, 1, 40);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const log = async (userId: string) => ((await server.inject({ url: `/api/rules/${r.id}`, headers: { authorization: `Bearer ${await createApiToken(app, userId, "test")}` } })).json().firings as { summary: string }[]).map((f) => f.summary);
      expect(await log(OWNER)).toHaveLength(2);
      expect(await log(xiaolin.id)).toEqual([expect.stringContaining("商城报错率")]);
    } finally { await server.close(); }
  });
});
