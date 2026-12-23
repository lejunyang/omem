import { describe, expect, it } from "vitest";
import { filterRows, tierOptions, tierText, type Row } from "../../../../web/src/modules/tracking/lib/overview.ts";
import { changeText, undoRequest, type Change, type Names } from "../../../../web/src/modules/tracking/lib/settings.ts";
import { conditionRows, conditionText, draftOf, howsOf, newTierId, rowsCondition, tierFacts, tierOf, tierProblem, type Condition, type Tier } from "../../../../web/src/modules/tracking/lib/tiers.ts";

const tier = (id: string, label: string, more: Partial<Tier> = {}): Tier => ({ id, label, hint: `${label}的说明`, flow: "delivery", split: "none", create: [], confirm: "requester", follow: "light", ...more });
const list = [tier("tweak", "小改动"), tier("normal", "常规需求"), tier("project", "大需求", { split: "line", confirm: "both", follow: "full", create: ["demo:story", "demo:gone"] })];

describe("级别怎么写给人看", () => {
  it("每级五件事都换成人话，认不出的流程和单子写明现在没有", () => {
    const names = { flow: (id: string) => (id === "delivery" ? "需求交付" : `${id}（现在没有这份流程）`), kind: (k: string) => (k === "demo:story" ? "需求单" : `${k}（现在没有这种单子）`) };
    expect(tierFacts(list[0], names).map(f => f.text)).toEqual(["需求交付", "不拆，一件跟到底", "不建", "提出的人", "松：整体状态里只算个数"]);
    expect(tierFacts({ ...list[2], flow: "old" }, names).map(f => f.text)).toEqual(["old（现在没有这份流程）", "拆成多件，挂在一条共同的线下", "需求单、demo:gone（现在没有这种单子）", "提出的人和负责人都要", "紧：整体状态里单独一块"]);
  });
  it("条件读成一句话，嵌套的加括号", () => {
    expect(conditionText({ field: "repos", op: "gte", value: "2" })).toBe("涉及的仓库不少于 2 个");
    expect(conditionText({ all: [{ field: "title", op: "contains", value: "文案" }, { not: { field: "ticket.field.优先级", op: "in", value: ["高", "紧急"] } }] })).toBe("标题包含“文案”，并且单子上的“优先级”不是“高”“紧急”里的任何一个");
    expect([{ field: "ticket.field.规模", op: "in", value: ["大", "很大"] }, { field: "title", op: "contains", value: ["文案", "换图"] }].map(c => conditionText(c))).toEqual(["单子上的“规模”是“大”“很大”其中之一", "标题包含“文案”“换图”其中之一"]);
    expect(conditionText({ any: [{ field: "ticket.status", op: "equals", value: "评审中" }, { all: [{ field: "source", op: "startsWith", value: "项目 A" }, { field: "detail", op: "is", value: true }] }] })).toBe("外部单子的状态是“评审中”，或者（来源开头是“项目 A”，并且说明有内容）");
    expect(conditionText({ not: { any: [{ field: "title", op: "matches", value: "^修" }, { field: "detail", op: "is", value: false }] } })).toBe("下面这些不成立（标题匹配正则“^修”，或者说明没有内容）");
  });
});

describe("固定条件和一行一条的编辑互转", () => {
  const back = (c: Condition) => { const r = conditionRows(c); return r && rowsCondition(r.mode, r.rows); };
  it("一条、几条都满足、满足一条、取反、几个词都能来回转", () => {
    const leaf: Condition = { field: "title", op: "contains", value: "文案" };
    expect(conditionRows(undefined)).toEqual({ mode: "all", rows: [] });
    expect(rowsCondition("any", [])).toBeUndefined();
    for (const c of [leaf, { all: [leaf, { field: "repos", op: "gte", value: "2" }] }, { any: [{ not: { field: "ticket.status", op: "equals", value: "已上线" } }, { field: "ticket.field.规模", op: "in", value: ["大", "很大"] }] }] as Condition[]) expect(back(c)).toEqual(c);
    expect(conditionRows({ any: [{ not: leaf }] })).toEqual({ mode: "any", rows: [{ field: "title", how: "!contains", value: "文案" }] });
    // 选“是其中之一”时几个词用顿号或逗号隔开都行。
    expect(rowsCondition("all", [{ field: "ticket.field.规模", how: "!in", value: "大， 很大、" }])).toEqual({ not: { field: "ticket.field.规模", op: "in", value: ["大", "很大"] } });
  });
  it("画不成一行一条的不转，原样留着", () => {
    const leaf: Condition = { field: "title", op: "contains", value: "文案" };
    for (const c of [{ all: [leaf, { any: [leaf] }] }, { not: { all: [leaf] } }, { not: { not: leaf } }, { field: "title", op: "contains", value: ["a", "b"] }, { field: "detail", op: "is", value: true },
      { field: "title", op: "gte", value: "2" }, { field: "source", op: "in", value: ["甲、乙"] }] as Condition[]) {
      expect(conditionRows(c)).toBeNull();
      const t = tier("a", "甲", { when: c });
      expect(tierOf({ ...draftOf(t), label: "乙" })).toEqual({ ...t, label: "乙" });
    }
  });
  it("仓库数只能比大小，单子的字段能比大小也能比文字", () => {
    expect(howsOf("repos")).toEqual(["gte", "lte", "equals"]);
    expect(howsOf("ticket.field.工时")).toEqual(expect.arrayContaining(["contains", "gte", "lte"]));
    expect(howsOf("title")).not.toContain("gte");
  });
});

describe("改级别", () => {
  it("草稿来回转不多不少；新级别的编号合规、不和已有的重", () => {
    for (const t of [...list, tier("a", "甲", { when: { field: "title", op: "contains", value: "文案" } })]) expect(tierOf(draftOf(t))).toEqual(t);
    const ids = new Set(Array.from({ length: 200 }, () => newTierId(["tweak"])));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
  });
  it("哪一级哪里没写好，说在那一级上", () => {
    const drafts = list.map(draftOf), at = (more: object) => { const d = { ...drafts[0], ...more }; return tierProblem(d, [d, ...drafts.slice(1)]); };
    expect(at({})).toBe("");
    expect(at({ label: " " })).toBe("还没起名字");
    expect(at({ label: "大需求 " })).toBe("有两级都叫“大需求”");
    expect(at({ hint: "" })).toBe("还没写什么样的需求算这一级");
    const cond = (field: string, how: string, value: string) => at({ rows: [{ field, how, value }] });
    expect(cond("title", "contains", " ")).toBe("有一条条件没写完");
    expect(cond("ticket.field.", "contains", "高")).toBe("有一条条件没写是单子上的哪个字段");
    expect(cond("repos", "gte", "两个")).toBe("“不少于”后面要写数字");
    expect(cond("title", "matches", "(")).toBe("“匹配正则”后面的写法不对");
    expect(cond("ticket.field.规模", "in", "、")).toBe("有一条条件没写完");
  });
});

describe("最近的修改里的级别", () => {
  const names: Names = { stage: id => id, member: id => id, chat: id => id, source: id => id, tierList: key => (key === "webpack:web" ? "“网页团队”" : "一份现在没有的清单"), signal: key => key };
  const change = (before: object, after: object) => ({ id: 1, at: "", by: { id: "lead", name: "小周" }, undoable: true, kind: "settings", before, after }) as Change;
  const text = (before: Tier[] | null, after: Tier[] | null) => changeText(change({ tiers: before }, { tiers: after }), names);
  it("说清改成自己的、回去、加减、改名、改了哪几项、调先后、换清单", () => {
    expect(text(null, list)).toBe("级别改成团队自己的 3 级：小改动、常规需求、大需求");
    expect(text(list, null)).toBe("级别不用团队自己改的了，回到插件或自带的那份");
    expect(text(list, [list[0], { ...list[1], label: "一般需求", follow: "full" }, tier("t-1", "专项")])).toBe("级别：加了“专项”；去掉“大需求”；“常规需求”改叫“一般需求”；“一般需求”改了跟得多紧");
    expect(text(list, [{ ...list[0], hint: "新说明", flow: "tweak", when: { field: "title", op: "contains", value: "文案" } }, list[1], list[2]])).toBe("级别：“小改动”改了说明、走哪份流程、什么情况直接算");
    expect(text(list, [list[1], list[0], list[2]])).toBe("级别：调了先后");
    expect(changeText(change({ tierList: null }, { tierList: "webpack:web" }), names)).toBe("级别清单选用“网页团队”");
    expect(changeText(change({ tierList: "webpack:web" }, { tierList: null }), names)).toBe("级别清单不再指定用哪一份");
  });
  it("撤回把改之前的样子写回去，没有团队清单时写 null", () => {
    expect(undoRequest(change({ tiers: null }, { tiers: list }))).toEqual({ path: "", body: { tiers: null } });
    expect(undoRequest(change({ tiers: list }, { tiers: null }))).toEqual({ path: "", body: { tiers: list } });
  });
});

describe("总览上的级别", () => {
  const row = (title: string, t: Partial<NonNullable<Row["tier"]>> | null): Row => ({
    item: { id: title, title, canOpen: true, canEdit: true, status: "open", dueAt: null, parentId: null }, owner: null, unmatchedOwner: null, stages: [], columns: [], objects: [], readAt: null, unreadable: false, signals: [],
    tier: t && { id: null, label: null, by: "model", byLabel: "决策模型", at: "2026-12-23T00:00:00Z", missing: false, ...t },
  });
  const rows = [row("小", { id: "tweak", label: "小改动" }), row("拿不准", {}), row("没看过", null), row("没人能定", { by: null, byLabel: "" }), row("旧的", { id: "gone", missing: true })];
  it("定了写名字，拿不准写没定下来，还没看过的不写", () => {
    expect(rows.map(r => tierText(r.tier))).toEqual(["小改动", "级别没定下来", "", "", "级别已不在清单里"]);
  });
  it("按级别筛，“没定的”不管是拿不准还是没看过；清单里删掉的单独一项", () => {
    const tiers = [{ id: "tweak", label: "小改动" }, { id: "normal", label: "常规需求" }];
    expect(tierOptions(rows, tiers).map(o => o.label)).toEqual(["全部级别", "小改动", "常规需求", "没定的", "已不在清单里的"]);
    expect(tierOptions(rows.slice(0, 1), tiers).map(o => o.label)).toEqual(["全部级别", "小改动", "常规需求", "没定的"]);
    const pick = (label: string) => filterRows(rows, { column: "", owner: "any", tier: tierOptions(rows, tiers).find(o => o.label === label)!.value, signal: "", unreadable: false, q: "" }).map(r => r.item.title);
    expect(["全部级别", "小改动", "常规需求", "没定的", "已不在清单里的"].map(pick)).toEqual([["小", "拿不准", "没看过", "没人能定", "旧的"], ["小"], [], ["拿不准", "没看过", "没人能定"], ["旧的"]]);
  });
});
