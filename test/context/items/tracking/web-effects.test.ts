import { expect, it } from "vitest";
import { flowLines, opened, pushLines, share, signalLines, tierLines, type Effects, type Row } from "../../../../web/src/modules/tracking/lib/effects.ts";

const row = (tags: string[] = [], days?: number, title: string | null = "导出按钮"): Row => ({ tags, ...(days === undefined ? {} : { days }), line: title === null ? null : { title, to: "/items/i", at: "2026-12-21T02:00:00Z", note: "" } });
const times = (n: number, tags: string[] = [], days?: number) => Array.from({ length: n }, () => row(tags, days));
const effects = (more: Partial<Effects> = {}): Effects => ({ few: 5, answerDays: 2, actDays: 5, kinds: [], pending: 0, flows: [], pushes: [], signals: [], tiers: { rows: [], changes: [] }, ...more });
const cells = (line: { cells: { label: string; rows: Row[]; after?: string }[] }) => line.cells.map(c => [c.label, c.rows.length, c.after ?? ""]);

it("不到五条的不给比例，一条都没有的什么也不写", () => {
  expect([share(0, 0, 5), share(3, 4, 5), share(2, 5, 5)]).toEqual(["", "共 4，还太少，看不出来", "共 5，40%"]);
});
it("推送：比例只算已经看得出来的；没发的不分原因放一格，一种都没有的不列", () => {
  const [line, ...rest] = pushLines(effects({ pushes: [{ kind: "status", rows: [] }, { kind: "nudge", rows: [...times(3, ["sent", "due", "heard"]), ...times(3, ["sent", "due"]), row(["sent", "edited"]), row(["dropped"]), row(["lapsed"])] }] }));
  expect(rest).toEqual([]);
  expect(cells(line)).toEqual([["发了", 7, ""], ["改过字才发", 1, ""], ["没发", 2, ""], ["有回应", 3, "共 6，50%"], ["撤回", 0, ""], ["负面表情", 0, ""]]);
});
it("提醒：后来没有了的写一半在几个工作日以内，只算没有之前推过的；停用了的标出来", () => {
  const [line] = signalLines(effects({ signals: [{ key: "team:a", name: "停太久", source: "团队标准", off: true, disputes: times(1), rows: [row(["gone", "acted", "due", "pushed"], 1), ...times(3, ["gone", "acted", "due"], 2), row(["gone", "acted", "due"], 9), row(["pushed"])] }] }));
  expect(line.sub).toBe("团队标准 · 已经停用");
  expect(cells(line)).toEqual([["出现", 6, ""], ["说不对", 1, ""], ["有人管", 5, "共 5，100%"], ["后来没有了", 5, "一半在 2 个工作日以内"], ["没有之前推过", 1, ""]]);
});
it("流程：只有一件改过的地方不单列；改级写成从哪级到哪级", () => {
  const [line] = flowLines(effects({ flows: [{ id: "ship", name: "需求交付", rows: [...times(3, ["changed"]), row()], places: [{ text: "去掉「视觉验收」", inARow: 3, rows: times(3) }, { text: "「测试」换成小周来做", inARow: 1, rows: times(1) }] }] }));
  expect(line.to).toBe("/flows?flow=ship");
  expect(cells(line)).toEqual([["走过", 4, ""], ["改过步骤", 3, "共 4，还太少，看不出来"], ["去掉「视觉验收」", 3, "最近连着 3 件"]]);
  expect(tierLines(effects({ tiers: { rows: [], changes: [{ from: "小改动", to: "常规需求", rows: times(2) }] } })).map(l => [l.name, ...cells(l)])).toEqual([["小改动 → 常规需求", ["几件", 2, ""]]]);
});
it("打不开的只说还有几条", () => {
  expect(opened([row(), row([], undefined, null), row([], undefined, null)])).toMatchObject({ list: [{ title: "导出按钮" }], hidden: 2 });
});
