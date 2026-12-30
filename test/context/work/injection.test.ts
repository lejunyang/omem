import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { pageBase, writePage } from "../../../src/context/wiki/store.ts";
import { workStateBrief } from "../../../src/context/work/work-state.ts";
import { registerWorkSummaryInjections, type WorkSummaryColdInput, type WorkSummaryTurnInput } from "../../../src/context/work/injection.ts";
import { clearContextRegistryForTests, contextInjection, contextPredicate } from "../../../src/kernel/modules/context-registry.ts";

const app = await testApp();
afterEach(() => restore());
let restore = () => {};
const common = { app, runId: null, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set<string>(), scene: ["chat"] };
const bytes = (actual: string, expected: string) => expect(Buffer.from(actual)).toEqual(Buffer.from(expected));

it.each([500, 80])("cold/turn 独立沿用旧 brief 的 %i 字预算、工具提示和标题", async chars => {
  restore = clearContextRegistryForTests();
  registerWorkSummaryInjections();
  await writePage(app, "personal", "state/work", { meta: { title: "工作近况", updated: "2026-12-13" }, body: `## 摘要\n\n${"项目 A 正在逐项验收。".repeat(70)}` }, { base: pageBase(app, "personal", "state/work"), actor: "user" });
  app.config.workState.briefChars = chars;
  for (const withTools of [true, false]) {
    const brief = await workStateBrief(app, undefined, withTools);
    // Saving the page stamps the day it was saved, so the date here is whatever today is.
    expect(brief).toMatch(/整理于 \d{4}-\d{2}-\d{2}/);
    expect(brief.includes("全文 read_page")).toBe(withTools);
    expect(brief.split("\n")[0].length).toBe(chars);
    const cold: WorkSummaryColdInput = { ...common, slot: "cold", ownerTurn: true, hasItem: false, inject: true, brief };
    const turn: WorkSummaryTurnInput = { ...common, slot: "turn", ownerTurn: true, hasItem: false, inject: true, brief, currentBrief: brief, canResume: true, stamp: "new", workStateSeen: "old" };
    bytes(await contextInjection<"cold", WorkSummaryColdInput>("work.summary", "cold")!.value.render(cold), `## 本人近况\n\n${brief}`);
    bytes(contextInjection<"turn", WorkSummaryTurnInput>("work.summary", "turn")!.value.render(turn) as string, `# 本人近况（会话开始后重新整理过）\n\n${brief}`);
  }
});

it("cold 与 turn 分别保留主人/无事项/开关及续轮 stamp 条件", async () => {
  restore = clearContextRegistryForTests();
  registerWorkSummaryInjections();
  const cold: WorkSummaryColdInput = { ...common, slot: "cold", ownerTurn: true, hasItem: false, inject: true, brief: "摘要" };
  const turn: WorkSummaryTurnInput = { ...cold, slot: "turn", currentBrief: cold.brief, canResume: true, stamp: "new", workStateSeen: "old" };
  const allowCold = contextPredicate<"cold", WorkSummaryColdInput>("work.summary", "cold")!.value;
  const allowTurn = contextPredicate<"turn", WorkSummaryTurnInput>("work.summary", "turn")!.value;
  for (const patch of [{}, { ownerTurn: false }, { hasItem: true }, { inject: false }, { brief: "" }]) {
    const c = { ...cold, ...patch };
    const t = { ...turn, ...patch };
    expect(await allowCold(c)).toBe(c.ownerTurn && !c.hasItem && c.inject && !!c.brief);
    expect(await allowTurn(t)).toBe(t.ownerTurn && !t.hasItem && t.inject && !!t.brief && t.canResume && t.workStateSeen !== t.stamp);
  }
  expect(await allowCold(cold)).toBe(true);
  expect(await allowTurn({ ...turn, canResume: false })).toBe(false);
  expect(await allowTurn({ ...turn, workStateSeen: "new" })).toBe(false);
  expect(await allowTurn({ ...turn, workStateSeen: undefined })).toBe(true);
  const changed = { ...turn, currentBrief: "无工具的摘要" };
  expect(await allowTurn(changed)).toBe(true);
  bytes(contextInjection<"turn", WorkSummaryTurnInput>("work.summary", "turn")!.value.render(changed) as string, "# 本人近况（会话开始后重新整理过）\n\n无工具的摘要");
  expect(await allowTurn({ ...turn, currentBrief: "" })).toBe(true);
});
