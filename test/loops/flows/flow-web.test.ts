import { describe, expect, it } from "vitest";
import { boardLine, duration, heldBy, nextWords, ownerTurn, stageActions, stageColour, stageLine, stateWord, evidenceLink, type FlowStage } from "../../../web/src/modules/flows/lib/flow.ts";

const at = "2026-11-15T00:00:00Z";
const s = (patch: Partial<FlowStage> = {}): FlowStage => ({ id: "push", name: "推送", instruction: "核对评审后推送", state: "pending", attempt: 1, since: at, enteredAt: at, doneAt: null, by: null, waitingOn: null, evidence: [], note: "", gate: "auto", fixed: false, question: null, carrier: { kind: "owner", label: "本人" }, ...patch });
describe("流程呈现", () => {
  it("本版验收只能由本人打开原卡。事项主人可以重派，不能替点或跳过", () => {
    const stage = s({ state: "doing", waitingOn: "小林", assignee: { id: "lin", name: "小林" },
      acceptance: { status: "review", version: "清单第 2 版", reviewer: "小林" } });
    expect(stageActions(stage, "lin")).toEqual([]);
    expect(stageActions(stage, "owner").map(a => a.action)).toEqual(["reopen"]);
    expect(nextWords(stage)).toContain("清单第 2 版");
    expect(nextWords(stage)).not.toContain("做完了");
  });
  it("时长有分钟、小时、天边界，未来时间不显示负数", () => {
    for (const [minutes, word] of [[0, "不足 1 分钟"], [1, "1 分钟"], [59, "59 分钟"], [60, "1 小时"], [1439, "23 小时"], [1440, "1 天"]] as const) expect(duration(at, Date.parse(at) + minutes * 60000)).toBe(word);
    expect(duration(at, Date.parse(at) - 1000)).toBe("不足 1 分钟");
    expect(duration(null)).toBe("");
    expect(duration("invalid")).toBe("");
  });
  it("七种状态只用四种颜色，跳过和复核通过文字区分", () => {
    const states = ["pending", "gated", "doing", "blocked", "done", "skipped", "stale"] as const;
    expect(states.map((state) => stageColour(s({ state })))).toEqual(["quiet", "warn", "accent", "warn", "ok", "quiet", "quiet"]);
    expect(stageColour(s({ state: "doing", by: "owner" }))).toBe("warn");
    expect(stageLine(s({ state: "doing", attempt: 2 }), Date.parse(at) + 3600000)).toBe("1 小时前开始 · 第 2 次");
    expect(stageLine(s({ state: "gated" }), Date.parse(at) + 14400000)).toBe("等你 · 4 小时");
    expect(stageLine(s({ state: "done", doneAt: "2026-11-15T02:00:00Z" }))).toBe("2 小时");
    expect(stageLine(s({ state: "stale" }))).toBe("待复核");
    expect(stageLine(s())).toBe("");
  });
  it("别人的事项写“等 某人”，不写“等你 / 轮到你”", () => {
    expect(stageLine(s({ state: "gated" }), Date.parse(at) + 14400000, "小王")).toBe("等 小王 · 4 小时");
    for (const st of [s({ state: "doing", by: "owner" }), s({ state: "gated" }), s({ state: "blocked", waitingOn: "owner" }), s({ state: "doing", question: "done" })]) {
      const words = nextWords(st, "小王");
      expect(words).toContain("小王");
      expect(words).not.toMatch(/轮到你|等你/);
    }
    expect(nextWords(s({ state: "doing", by: "owner" }))).toContain("轮到你");
  });
  it("按钮区分进入关卡、本人执行、完成确认和卡住，要求原因的动作不会遗漏", () => {
    expect(stageActions(s({ state: "gated" })).map((a) => a.label)).toEqual(["开始", "先别做", "跳过这一段"]);
    expect(stageActions(s({ state: "doing", by: "owner" })).map((a) => a.label)).toEqual(["做完了", "跳过这一段"]);
    expect(stageActions(s({ state: "doing", question: "done" })).map((a) => a.label)).toEqual(["确认", "还不行"]);
    expect(stageActions(s({ state: "blocked" })).every((a) => a.reason)).toBe(true);
    expect(stageActions(s({ state: "doing" }))).toEqual([]);
    expect(stageActions(s({ state: "doing", waitingOn: "owner", question: "refuse" }))).toEqual([{ action: "reopen", label: "还不行", reason: true }]);
    expect(stageColour(s({ state: "doing", waitingOn: "owner" }))).toBe("warn");
    expect(stageActions(s({ state: "done" }))).toEqual([]);
    expect(nextWords(s({ state: "blocked", waitingOn: "小王" }))).toContain("卡住：等 小王 回复");
    // Stopped by a plugin's check: while the card waits, its own 仍然通过 / 等处理 are the answer; after 等处理, check again.
    const review = { summary: "", refs: [], failed: [{ id: "stagekit:word", reason: "缺少验收词" }] };
    expect(stageActions(s({ state: "blocked", gateReview: { ...review, ask: { id: "a", status: "pending", choice: null, answeredAt: null } } })).map((a) => a.label)).toEqual(["重开"]);
    expect(stageActions(s({ state: "blocked", gateReview: { ...review, ask: { id: "a", status: "answered", choice: "hold", answeredAt: at } } })).map((a) => a.label)).toEqual(["处理好了，重新检查", "重开"]);
  });
  it("依据使用现有引用入口及运行、方案路由", () => {
    expect(evidenceLink("src:s123#L1-L3")).toBeNull();
    expect(evidenceLink("design:d123")).toBe("#/code/designs/d123");
    expect(evidenceLink("run:r123")).toBe("#/runs/r123");
  });
  it("没有飞书问卡的本人阶段，网页仍显示做完和跳过，不提示做完要回来点", () => {
    const words = "跟着发布单上线。做完不用回来点。";
    const stage = s({ state: "doing", by: "owner", waitingOn: "owner", card: { title: "上线：到你了", itemTitle: "项目 A", flowUrl: "", discussUrl: "",
      sections: [{ label: "这一段要做什么", text: words }], options: [], askId: null } });
    expect(nextWords(stage)).toBe(words);
    expect(stageActions(stage)).toEqual([{ action: "done", label: "我做完了" }, { action: "skip", label: "跳过这一段", reason: true }]);
  });
  it("交给某个人的阶段：别人读到“等 小王 / 小林确认”，他自己读到“等你”，只有他能点的按钮", () => {
    const doing = s({ state: "doing", by: "person:xw", waitingOn: "小王", assignee: { id: "xw", name: "小王" }, carrier: { kind: "person", label: "小王" } });
    const gated = s({ state: "gated", waitingOn: "小林", assignee: { id: "xl", name: "小林" }, gate: "person", personGate: { ref: "小林", name: "小林" } });
    const later = Date.parse(at) + 7200000;
    // Not the owner's turn: the owner's page and board do not say 等你.
    expect([doing, gated].map((st) => [heldBy(st)?.name, ownerTurn(st)])).toEqual([["小王", false], ["小林", false]]);
    expect(stageLine(doing, later)).toBe("等 小王 · 2 小时");
    expect(stageLine(gated, later)).toBe("等 小林确认 · 2 小时");
    expect(stageLine(doing, later, null, "xw")).toBe("等你 · 2 小时");
    expect(stateWord(gated)).toBe("等 小林确认");
    expect(stateWord(gated, "xl")).toBe("等你确认");
    expect([stageColour(doing), stageColour(doing, "xw")]).toEqual(["accent", "warn"]);
    expect(nextWords(doing)).toContain("等 小王 做");
    expect(nextWords(gated, "小周")).toContain("等 小林 点头");
    expect(nextWords(doing, "小周", "xw")).toContain("交给你了");
    // The one it is handed to: only what a holder may do. The owner: the same on their behalf, plus skipping.
    expect(stageActions(doing, "xw")).toEqual([{ action: "done", label: "做完了" }]);
    expect(stageActions(gated, "xl").map((a) => a.action)).toEqual(["confirm", "hold"]);
    expect(stageActions(doing, "owner").map((a) => a.label)).toEqual(["替小王点做完了", "跳过这一段"]);
    expect(stageActions(gated).map((a) => a.label)).toEqual(["替小林点开始", "先别做", "跳过这一段"]);
    expect(stageActions(s({ ...doing, question: "done" }), "xw")).toEqual([{ action: "confirm", label: "确认做完了" }]);
    // Handed to the item's own owner: their own turn, as before.
    const own = s({ state: "doing", by: "person:owner", waitingOn: "owner", assignee: { id: "owner", name: "主人" } });
    expect([heldBy(own), ownerTurn(own)]).toEqual([null, true]);
    // The board: someone else's start, a stage handed to you.
    const row = { itemId: "i1", title: "退款改造", spaceId: "proj", flowId: "f", flowName: "需求", stage: { id: "go", name: "上线", state: "gated" as const }, since: at, stale: false, dueAt: null };
    expect(boardLine({ ...row, waiting: "person", waitingOn: "小林" }, later)).toBe("等 小林确认 · 2 小时");
    expect(boardLine({ ...row, stage: { ...row.stage, state: "doing" }, waiting: "you" }, later)).toBe("等你 · 2 小时");
  });
});
