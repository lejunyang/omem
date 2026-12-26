import { expect, it } from "vitest";
import { captureConditions, tryCondition, type CaptureCondition } from "../../../../../src/kernel/identity/capture/rules.ts";
import {
  because, conditionProblem, conditionRows, conditionText, draftCondition, draftName, draftOf, draftProblem, draftSentence, followOption, judgedText, lookAt, moved, newDraft, newRow, onlyFiles, rowsCondition, rowText, timeRange, whoReads,
  type Condition, type Rule,
} from "../../../../../web/src/modules/members/lib/my-material.ts";

/** “我的资料”里条件和界面之间的转换（web/src/modules/members/lib/my-material.ts）。 */
const names = { oc_duty: "值班群", NodeA: "项目 A 手册" };
const round = (c: Condition) => {
  const drawn = conditionRows(c)!;
  return rowsCondition(drawn.mode, drawn.rows, names);
};

it("条件画成一行一条，再存回去意思不变", () => {
  const cases: [Condition, Condition][] = [
    [{ field: "muted", op: "is", value: true }, { field: "muted", op: "is", value: true }],
    [{ field: "muted", op: "is", value: false }, { not: { field: "muted", op: "is", value: true } }],
    [{ field: "kind", op: "equals", value: "p2p" }, { field: "kind", op: "in", value: ["p2p"] }],
    [{ all: [{ field: "name", op: "contains", value: ["聚餐", "面试"] }, { not: { field: "peer", op: "equals", value: "小王" } }] },
      { all: [{ field: "name", op: "contains", value: ["聚餐", "面试"] }, { not: { field: "peer", op: "in", value: ["小王"] } }] }],
    [{ any: [{ field: "text", op: "startsWith", value: "密" }, { field: "sender", op: "in", value: ["小林"] }] },
      { any: [{ field: "text", op: "startsWith", value: ["密"] }, { field: "sender", op: "in", value: ["小林"] }] }],
    [{ field: "target", op: "in", value: ["oc_duty", "folder:F1"] }, { field: "target", op: "in", value: ["oc_duty", "folder:F1"], names: { oc_duty: "值班群" } }],
  ];
  const facts = [{ kind: "p2p" as const, muted: true, name: "周五聚餐", peer: ["小王"], target: ["oc_duty"] }, { kind: "group" as const, muted: false, name: "项目 A", target: ["oc_a"], text: "密", sender: ["小林"] }];
  for (const [written, saved] of cases) {
    expect(round(written)).toEqual(saved);
    expect(captureConditions.safeParse(saved).success).toBe(true);
    for (const f of facts) expect(tryCondition(saved as CaptureCondition, f)).toBe(tryCondition(written as CaptureCondition, f));
  }
});

it("套了几层的、词里带顿号的只读着显示，存的时候原样留下", () => {
  const nested: Condition = { all: [{ field: "muted", op: "is", value: true }, { any: [{ field: "name", op: "contains", value: "值班" }, { field: "external", op: "is", value: true }] }] };
  expect(conditionRows(nested)).toBeNull();
  expect(conditionRows({ not: { all: [{ field: "muted", op: "is", value: true }] } })).toBeNull();
  expect(conditionRows({ field: "name", op: "contains", value: "甲、乙" })).toBeNull();
  const rule: Rule = { id: "cr_1", name: "值班照收", conditions: nested, collect: "ingest", scope: null, enabled: true, says: "免打扰，并且（名字包含 值班，或者有外部成员）" };
  const draft = draftOf(rule);
  expect(draft).toMatchObject({ rows: null, id: "cr_1", collect: "ingest" });
  expect(draftCondition(draft, names)).toBe(nested);
  expect(conditionText(nested, rule.says, names)).toBe(rule.says);
  expect(conditionText({ any: [{ field: "muted", op: "is", value: true }, { field: "name", op: "contains", value: "聚餐" }] }, "", names)).toBe("设了免打扰，或者名字包含“聚餐”");
  expect(draftProblem(draft)).toBe("");
});

it("没写完的、什么都不改的存不了；没起名字时用条件当名字", () => {
  expect(conditionProblem(newDraft())).toContain("名字");
  expect(conditionProblem(newDraft({ rows: [] }))).toBe("至少写一条条件");
  const muted = newDraft({ rows: [newRow("muted")] });
  expect(conditionProblem(muted)).toBe("");
  expect(draftProblem(muted)).toContain("至少选一个");
  expect(draftProblem({ ...muted, scope: "private" })).toBe("");
  expect([draftProblem({ ...muted, everyone: true }), draftProblem({ ...muted, everyone: true, collect: "skip" })]).toEqual(["选一种处理方式，不然这条规则什么也不改", ""]);
  expect(draftName(muted, names)).toBe("设了免打扰");
  expect(draftName({ ...muted, name: " 不收免打扰 " }, names)).toBe("不收免打扰");
  const long = newDraft({ rows: [{ ...newRow("name"), text: Array(30).fill("聚餐").join("、") }] });
  expect(draftName(long, names).length).toBeLessThanOrEqual(60);
});

it("一行读成一句话，会话和文档说名字", () => {
  expect(rowText({ ...newRow("target"), ids: ["oc_duty", "oc_x"] }, names)).toBe("值班群、一个会话或文档");
  expect(rowText({ ...newRow("kind"), how: "!in", ids: ["group", "topic"] }, names)).toBe("不是群、话题群");
  expect(rowText({ ...newRow("name"), text: "聚餐，面试" }, names)).toBe("名字包含“聚餐”、“面试”");
  expect((["muted", "external", "offHours"] as const).map(f => rowText({ ...newRow(f), how: "!is" }, names))).toEqual(["没设免打扰", "没有外部成员", "工作时间里"]);
});

it("谁能看：仅私下的只有自己；别的连同飞书里本来就看得到的同事，和能看成员个人空间的主人", () => {
  expect(whoReads({ what: "group", scope: "private" }, "阿青")).toBe("只有你能看");
  expect(whoReads({ what: "event", scope: "mine" }, null)).toBe("只有你能看");
  expect(whoReads({ what: "p2p", scope: "mine" }, null)).toBe("你和会话里的同事能看");
  expect(whoReads({ what: "doc", scope: "shared" }, "阿青")).toBe("你、飞书里有权限的同事和阿青能看");
  expect(whoReads({ what: "bot", scope: "mine" }, "阿青")).toBe("你和阿青能看");
});

it("只管文档的规则拿会话试不出来，要说一声", () => {
  const docs = { ...newRow("kind"), ids: ["doc", "meeting"] };
  expect(onlyFiles(newDraft({ rows: [docs, newRow("name")] }))).toBe(true);
  expect(onlyFiles(newDraft({ rows: [docs, newRow("name")], mode: "any" }))).toBe(false);
  expect(onlyFiles(newDraft({ rows: [{ ...docs, ids: ["doc", "group"] }] }))).toBe(false);
});

it("现在这样是因为什么；时间筛选；挪位置", () => {
  expect(because({ value: "skip", by: "rule", rule: "cr_1", name: "免打扰的不收" }, false)).toBe("规则“免打扰的不收”");
  expect(because({ value: "skip", by: "rule", rule: "cr_2", name: "聚餐群不采集", everyone: true }, false)).toBe("全局规则“聚餐群不采集”");
  expect(because({ value: "ingest", by: "setting" }, true)).toBe("单独设的");
  expect(because({ value: "ingest", by: "setting" }, false)).toBe("在 设置 → 采集 里订阅了它");
  expect(followOption({ value: "skip", by: "default" }, "不收").label).toBe("不收（默认）");
  expect(followOption({ value: "skip", by: "setting" }, "不收").label).toBe("按规则和默认");
  const now = Date.parse("2026-12-23T00:00:00.000Z");
  expect([timeRange("", now), timeRange("7", now), timeRange("-90", now)]).toEqual([{}, { since: "2026-12-16T00:00:00.000Z" }, { until: "2026-09-24T00:00:00.000Z" }]);
  expect(moved(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
  expect(moved(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
  expect(moved(["a", "b", "c"], 0, 9)).toEqual(["b", "c", "a"]);
});

it("一句话说明：来回不走样，一条规则只能写一句；套了几层的也认得出要模型判断", () => {
  const about: Condition = { field: "about", op: "equals", value: "聊到招聘、薪资的", unsure: "hold" }, both: Condition = { all: [{ field: "kind", op: "in", value: ["p2p"] }, { not: { field: "about", op: "equals", value: "聊工作的" } }] };
  for (const c of [about, both]) {
    expect(round(c)).toEqual(c);
    expect(captureConditions.safeParse(c).success).toBe(true);
  }
  const draft = newDraft({ rows: [{ ...newRow("about"), text: " 聊到招聘的 " }], collect: "skip" });
  expect([draftProblem(draft), draftSentence(draft), draftName(draft, names)]).toEqual(["", "聊到招聘的", "“聊到招聘的”"]);
  expect(conditionText(both, "", names)).toBe("和同事的单聊，并且不是“聊工作的”");
  expect(conditionProblem(newDraft({ rows: [newRow("about")] }))).toContain("还没写完");
  expect(conditionProblem({ ...draft, rows: [...draft.rows!, { ...newRow("about"), text: "另一句" }] })).toContain("最多写一句");
  // 全局的一句话只看文档、日程和妙记：选它时补上类型，去掉类型就不让存。
  const all = lookAt(newDraft({ everyone: true, collect: "skip", rows: [newRow("muted"), newRow("name")] }), 1, { ...newRow("about"), text: "讲薪酬的" });
  expect([all.rows!.map(r => r.field), all.rows![0].ids, draftProblem(all)]).toEqual([["kind", "muted", "about"], ["doc", "event", "meeting"], ""]);
  expect(draftProblem({ ...all, rows: all.rows!.slice(1) })).toContain("只看文档、日程和妙记");
  expect(draftProblem({ ...all, mode: "any" })).toContain("都满足才算");
  expect(lookAt(newDraft(), 0, newRow("about")).rows!.map(r => r.field)).toEqual(["about"]);
  expect(draftSentence(draftOf({ id: "cr_1", name: "招聘", conditions: { any: [{ all: [about] }] }, collect: "skip", scope: null, enabled: true, says: "" }))).toBe("聊到招聘、薪资的");
  expect([judgedText({}), judgedText({ sure: 0.934 }), judgedText({ sure: 0.55, waits: "doubt" }), judgedText({ waits: "model" })]).toEqual(["", "模型判的，把握 93%", "模型没把握（55%），先没采集", expect.stringContaining("没有响应")]);
});
