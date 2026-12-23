import { describe, expect, it } from "vitest";
import { addRow, blockingText, breakdownText, dropRow, dropStone, goalOf, goalOptions, planText, tableChanges, tableOf, tableProblem, waitable, whenOf, type Milestone, type Row, type Table } from "../../../../web/src/modules/tracking/lib/plan.ts";

const named = (id: string, title: string | null = id) => ({ id, title, canOpen: !!title });
const stone = (more: Partial<Milestone> = {}): Milestone => ({ id: "m1", name: "提测", due: "2026-12-18", reachedAt: null, met: 1, total: 2, needs: [], plan: { day: "2026-12-23", late: 3, on: named("接口"), undated: [] }, ...more });
const now = Date.parse("2026-12-20T04:00:00Z");

describe("里程碑下面那一句", () => {
  it("写按现在的计划哪天、晚几天、晚在哪件；没有日期的写算不准，不下结论", () => {
    expect(planText(stone(), now)).toEqual({ text: "按现在的计划 12/23 能到，晚 3 个工作日，晚在「接口」", late: true });
    expect(planText(stone({ plan: { day: "2026-12-17", late: 0, on: null, undated: [named("a"), named("b")] } }), now)).toEqual({ text: "按现在的计划 12/17 能到；有 2 件没有日期，算不准", late: false });
    expect(planText(stone({ plan: { day: null, late: null, on: null, undated: [named("a")] } }), now).text).toBe("有 1 件没有日期，算不准");
    expect(planText(stone({ reachedAt: "2026-12-18T04:00:00Z", plan: null }), now)).toEqual({ text: "12/18 达成", late: false });
  });
  it("挡住了哪几件、拆到哪一步", () => {
    expect(blockingText({ ...named("接口"), days: 3, waits: ["前端", "联调", "文案", "回归"].map(t => named(t)) })).toBe("「接口」挡住了「前端」「联调」「文案」等 4 件，3 个工作日了");
    expect(blockingText({ ...named("x", null), days: 0, waits: [named("前端")] })).toBe("「一件你看不到的事」挡住了「前端」");
    expect(breakdownText({ proposal: { id: "p", rows: 4 }, run: null })).toContain("新拆 4 件");
    expect(breakdownText({ proposal: null, run: { id: "r", status: "running" } })).toContain("助手在读需求文档");
    // 没交表也说一声，不能悄悄没了。
    expect([breakdownText({ proposal: null, run: { id: "r", status: "done" } }), breakdownText({ proposal: null, run: { id: "r", status: "failed" } }), breakdownText({ proposal: null, run: null }), breakdownText(undefined)]).toEqual(["助手看完材料，没有交拆分表，还缺什么它写在运行里。", "上次没有拆成。", "", ""]);
  });
});

describe("到哪算达成", () => {
  const columns = ["设计中", "开发中", "测试", "上线了"].map(id => ({ id, label: id }));
  it("选一列就连同更靠后的几列；写不出来的条件认得出是别的", () => {
    expect(goalOptions(columns).map(o => o.label)).toEqual(["都要做完", "到“设计中”或更后面", "到“开发中”或更后面", "到“测试”或更后面", "到“上线了”"]);
    expect(whenOf(columns, "测试")).toEqual({ all: [{ field: "column", op: "in", value: ["测试", "上线了"] }] });
    for (const goal of ["", "测试", "上线了"]) expect(goalOf(columns, whenOf(columns, goal))).toBe(goal);
    expect(goalOf(columns, { all: [{ field: "column", op: "in", value: ["测试"] }] })).toBeNull();
    expect(goalOf(columns, { any: [{ field: "blocked", op: "is", value: false }] })).toBeNull();
  });
});

describe("改拆分表", () => {
  const row = (key: string, more: Partial<Row> = {}): Row => ({ key, item: null, title: key, detail: "", owner: "lin", tier: null, due: null, waits: [], milestone: null, basis: [], ...more });
  const table = (): Table => tableOf({ lineId: "x", rows: [row("a"), row("b", { waits: ["a"], milestone: "m" }), row("c", { waits: ["b"] })], milestones: [{ key: "m", id: null, name: "提测", due: null, columns: [] }] });
  it("能等的只有不在等自己的那些；去掉一行，别的行不再等它", () => {
    const t = table();
    expect(waitable(t, "a").map(r => r.key)).toEqual([]);
    expect(waitable(t, "c").map(r => r.key)).toEqual(["a", "b"]);
    dropRow(t, "a");
    expect(t.rows.map(r => [r.key, r.waits])).toEqual([["b", []], ["c", ["b"]]]);
    dropStone(t, "m");
    expect(t.rows[0].milestone).toBeNull();
  });
  it("还差什么说清是哪一行；改了什么说成一句", () => {
    const before = table(), t = table();
    expect([tableProblem(t), tableChanges(before, t)]).toEqual(["", ""]);
    t.rows[0].owner = null;
    expect(tableProblem(t)).toBe("「a」还没选谁来做");
    t.rows[0].owner = "wang"; addRow(t);
    expect(tableProblem(t)).toBe("第 4 行还没写标题");
    Object.assign(t.rows[3], { title: "回归", owner: "lin" }); dropRow(t, "c"); t.rows[1].milestone = null;
    expect(tableProblem(t)).toContain("里程碑“提测”下面一件都没有");
    dropStone(t, "m");
    expect(tableProblem(t)).toBe(""); expect(tableChanges(before, t)).toBe("加了 1 件，改了 2 件，去掉了 1 件，改了里程碑");
  });
});
