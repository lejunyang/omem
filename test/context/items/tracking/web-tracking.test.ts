import { describe, expect, it } from "vitest";
import { alsoIn, blockers, day, filterRows, lanes, ownerOptions, ownerText, related, stayed, type Row, type Stage, type Ticket } from "../../../../web/src/modules/tracking/lib/overview.ts";
import { changeText, columnIndex, placeStage, startColumns, undoRequest, type Change, type KnownStage, type Names } from "../../../../web/src/modules/tracking/lib/settings.ts";
import { setTimeZone } from "../../../../web/src/lib/time.ts";

setTimeZone("Asia/Shanghai");
const now = Date.parse("2026-12-23T04:00:00Z");
const stage = (id: string, column: string, since: string | null = null): Stage => ({ id, label: id, group: null, since, due: null, owners: [], column });
const ticket = (key: string, more: Partial<Ticket> = {}): Ticket => ({ id: `fo_${key}`, kind: "demo:story", kindLabel: "需求单", key, title: key, link: `https://demo.example.test/${key}`, own: true, statusLabel: "进行中", final: false, stages: [], dueAt: null, releaseAt: null, blockers: [], links: [], readAt: "2026-12-23T02:00:00Z", unreadable: null, ...more });
const row = (title: string, more: Partial<Row> = {}): Row => ({
  item: { id: title, title, canOpen: true, status: "open", dueAt: null, parentId: null }, owner: { id: "lin", name: "小林" }, unmatchedOwner: null,
  stages: [], columns: [], objects: [ticket(title)], readAt: null, unreadable: false, tier: null, ...more,
});

describe("总览怎么读", () => {
  it("停了几天按日历日算，只有日期的不按时区挪", () => {
    expect(stayed(stage("fe", "研发", "2026-12-20"), now)).toBe("停了 3 天");
    // 上海已经是 23 日凌晨。
    expect(stayed(stage("fe", "研发", "2026-12-22T17:00:00Z"), now)).toBe("今天到的");
    expect(stayed(stage("fe", "研发"), now)).toBe("");
    expect([day("2026-12-30", now), day("2027-01-05", now)]).toEqual(["12/30", "2027/01/05"]);
  });
  it("一件同时在两列，两列都有它并写明还在哪；没读到过的单独一列", () => {
    const both = row("甲", { stages: [stage("fe", "研发"), stage("qa", "测试")], columns: ["研发", "测试"] }), unread = row("乙");
    const columns = [{ key: "研发", name: "研发" }, { key: "测试", name: "测试" }, { key: "other", name: "其他" }];
    expect(lanes(columns, [both, unread]).map(l => [l.name, l.rows.map(r => r.item.title)])).toEqual([["研发", ["甲"]], ["测试", ["甲"]], ["其他", []], ["还没读到", ["乙"]]]);
    expect(alsoIn(both, "研发", columns)).toBe("测试");
    expect(alsoIn({ ...both, columns: ["研发", "other"] }, "研发", columns)).toBe("其他");
  });
  it("负责人：没对应上的写明，没写的排最后；能按人、列、读不到、标题和单号筛", () => {
    const rows = [
      row("导出列表", { owner: null, unmatchedOwner: { id: "xiaolin", name: "小林" }, columns: ["研发"] }), row("改版", { unreadable: true, objects: [ticket("S-2")] }), row("别的", { owner: null }),
    ];
    expect(rows.map(ownerText)).toEqual(["小林（未对应）", "小林", "没写负责人"]);
    expect(ownerOptions(rows).map(o => o.label)).toEqual(["小林", "小林（未对应）", "没写负责人"]);
    const pick = (f: Partial<Parameters<typeof filterRows>[1]>) => filterRows(rows, { column: "", owner: "any", tier: "", unreadable: false, q: "", ...f }).map(r => r.item.title);
    expect([pick({}), pick({ owner: "x:xiaolin" }), pick({ owner: "" }), pick({ column: "研发" }), pick({ unreadable: true }), pick({ q: " s-2" })])
      .toEqual([["导出列表", "改版", "别的"], ["导出列表"], ["别的"], ["导出列表"], ["改版"], ["改版"]]);
  });
  it("关联的单子：外部系统连着的带读到的状态，另外挂上的接在后面，不重复", () => {
    const r = row("甲", { objects: [
      ticket("S-1", { links: [{ kind: "demo:build", kindLabel: "开发单", key: "D-1", title: "导出接口", url: null, status: { label: "开发中", final: false } }, { kind: "demo:release", kindLabel: "发布单", key: "R-1", title: "一月第一版", url: null, status: null }], blockers: [{ reason: "等设计稿", waitingOn: "小王", since: "2026-12-21" }] }),
      ticket("D-1", { kind: "demo:build", own: false }), ticket("P-7", { kind: "git:pr", kindLabel: "合并请求", own: false, statusLabel: "已合并" }),
    ] });
    expect(related(r).map(x => [x.kindLabel, x.status])).toEqual([["开发单", "开发中"], ["发布单", null], ["合并请求", "已合并"]]);
    expect(blockers(r, now)).toEqual(["等设计稿 · 等小王 · 2 天了"]);
  });
});

describe("看板分列", () => {
  const known = (id: string, group: string | null, column: string, workflow = "网页需求"): KnownStage => ({ id, label: id, group, kind: "demo:story", kindLabel: "需求单", workflow, column, count: 0 });
  const stages = [known("ui", "设计", "设计"), known("fe", "研发", "研发"), known("be", "研发", "研发"), known("plan", null, "plan", "客户端需求")];
  it("第一次改从现在显示的几列开始，记阶段的 id", () => {
    expect(startColumns(stages)).toEqual([{ name: "设计", stages: ["ui"] }, { name: "研发", stages: ["fe", "be"] }, { name: "plan", stages: ["plan"] }]);
  });
  it("挪一个阶段只动它自己；从按分组归的列里拿出来，同组的留下", () => {
    const columns = [{ name: "在做", stages: ["研发"] }, { name: "单看", stages: [] as string[] }];
    expect(placeStage(columns, stages, stages[2], 1)).toEqual([{ name: "在做", stages: ["研发"] }, { name: "单看", stages: ["be"] }]);
    const out = placeStage(columns, stages, stages[2], -1);
    expect(out).toEqual([{ name: "在做", stages: ["fe"] }, { name: "单看", stages: [] }]);
    expect(stages.map(s => columnIndex(out, s))).toEqual([-1, 0, -1, -1]);
    expect(placeStage(out, stages, stages[1], 1)).toEqual([{ name: "在做", stages: [] }, { name: "单看", stages: ["fe"] }]);
  });
});

describe("最近的修改", () => {
  const names: Names = { stage: id => ({ fe: "前端开发", be: "后端开发", qa: "提测" })[id] ?? id, member: id => ({ lin: "小林", lead: "小周" })[id] ?? id, chat: () => "“项目 A 需求群”", source: () => "需求单", tierList: key => key };
  const settings = (before: object, after: object) => changeText({ id: 1, at: "", by: { id: "lead", name: "小周" }, undoable: true, kind: "settings", before, after } as Change, names);
  it("说清分列、人、群改了什么", () => {
    expect(settings({ columns: [] }, { columns: [{ name: "研发", stages: ["fe"] }, { name: "测试", stages: ["qa"] }] })).toBe("看板分成 2 列：研发、测试");
    expect(settings({ columns: [{ name: "研发", stages: ["fe"] }, { name: "测试", stages: ["qa"] }] }, { columns: [{ name: "开发", stages: ["fe"] }, { name: "测试", stages: ["qa", "be"] }] })).toBe("看板：“研发”改叫“开发”；后端开发放进“测试”");
    expect(settings({ columns: [{ name: "研发", stages: ["fe", "be"] }, { name: "旧", stages: ["qa"] }] }, { columns: [{ name: "研发", stages: ["fe"] }] })).toBe("看板：去掉“旧”；后端开发不归列了");
    expect(settings({ columns: [{ name: "甲", stages: [] }, { name: "乙", stages: [] }] }, { columns: [{ name: "乙", stages: [] }, { name: "甲", stages: [] }] })).toBe("看板：调了先后");
    expect(settings({ people: { demo: { a: "lin" } } }, { people: { demo: { b: "lead" } } })).toBe("人的对应：b 是小周；a 不再指定");
    expect(settings({ report: { chatId: null } }, { report: { chatId: "oc_1" } })).toBe("推送到“项目 A 需求群”");
    const join = { enabled: false, perDay: 10, asOwner: false };
    expect(settings({ join }, { join: { ...join, enabled: true } })).toBe("打开自动进需求群");
    expect(settings({ join }, { join: { ...join, perDay: 5 } })).toBe("每天最多进 5 个群");
    expect(settings({ join }, { join: { enabled: true, perDay: 10, asOwner: true } })).toBe("打开自动进需求群，允许用主人的身份拉机器人");
  });
  it("来源的撤回：改回之前的样子，新加的停用", () => {
    const after = { provider: "demo:stories", target: "shop", readBy: "lead", enabled: true };
    const change = (before: typeof after | null, next = after): Change => ({ id: 1, at: "", by: { id: "lead", name: "小周" }, undoable: true, kind: "source", before, after: next });
    expect(changeText(change(null), names)).toBe("加了来源 需求单「shop」，用小周的登录读");
    expect(changeText(change(after, { ...after, enabled: false }), names)).toBe("停用来源 需求单「shop」");
    expect(undoRequest(change({ ...after, readBy: "lin" }))).toEqual({ path: "/sources", body: { ...after, readBy: "lin" } });
    expect(undoRequest(change(null))).toEqual({ path: "/sources", body: { ...after, enabled: false } });
    expect(undoRequest({ ...change(null), kind: "settings", before: { columns: [] }, after: { columns: [] } } as Change)).toEqual({ path: "", body: { columns: [] } });
  });
});
