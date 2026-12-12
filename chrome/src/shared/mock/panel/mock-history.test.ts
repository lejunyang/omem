import { describe, expect, it } from "vitest";
import type { MockHistory } from "./mock-conversations.ts";
import { answeredRun, applyHistory, mergeAssistTurns, upsertById, type AssistTurn, type TalkHistoryState } from "./mock-history.ts";
import type { MockProposal } from "../mock-sync-types.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 2, minute)).toISOString();
const ms = (minute: number) => Date.parse(at(minute));
const talk = (patch: Partial<TalkHistoryState> = {}): TalkHistoryState => ({ turns: [], conversationId: null, conversationIds: [], fresh: false, history: "none", ...patch });
const history = (patch: Partial<MockHistory> = {}): MockHistory => ({ conversationId: "c-1", conversationIds: ["c-1"], messages: [], proposals: [], source: "omem", ...patch });
const proposal = (id: string, conversationId: string | null, status: MockProposal["status"] = "pending"): MockProposal =>
  ({ id, setId: "set-1", baseRevision: 1, status, runId: "r-1", conversationId, createdAt: at(1) });

describe("Mock 对话区：读回的记录怎么合", () => {
  it("omem 的消息换掉上次读到的那批；本地刚发出、omem 里已经有的那句不再单列，说明留着并按时间排", () => {
    const local: AssistTurn[] = [
      { role: "me", text: "旧缓存里的一句", at: ms(1), fromOmem: true },
      { role: "me", text: "退款列表为空", at: ms(5) },
      { role: "me", text: "还没写进 omem 的一句", at: ms(9) },
      { role: "note", text: "存下来了：给「退款列表」改一个变体", tone: "ok", at: ms(7) }
    ];
    const turns = mergeAssistTurns(local, [
      { role: "user", text: "退款列表为空", at: at(5) },
      { role: "assistant", text: "好的，加一个空列表的变体。", at: at(6), runId: "r-1" }
    ]);
    expect(turns.map((turn) => [turn.role, turn.text, !!turn.fromOmem])).toEqual([
      ["me", "退款列表为空", true],
      ["assistant", "好的，加一个空列表的变体。", true],
      ["note", "存下来了：给「退款列表」改一个变体", false],
      ["me", "还没写进 omem 的一句", false]
    ]);
    expect(answeredRun(turns, "r-1")).toBe(true);
    expect(answeredRun(turns, "r-2")).toBe(false);
  });

  it("同一句说了两遍：omem 里有几遍就抵掉几遍", () => {
    const local: AssistTurn[] = [{ role: "me", text: "再来", at: ms(1) }, { role: "me", text: "再来", at: ms(2) }];
    const turns = mergeAssistTurns(local, [{ role: "user", text: "再来", at: at(1) }]);
    expect(turns.filter((turn) => turn.role === "me")).toHaveLength(2);
    expect(turns.filter((turn) => !turn.fromOmem)).toHaveLength(1);
  });

  it("先缓存后接口：缓存只在还没显示过时用，接口到了以接口为准", () => {
    const cached = applyHistory(talk(), history({ source: "cache", messages: [{ role: "user", text: "上次的", at: at(1) }] }), false);
    expect(cached?.state.history).toBe("cache");
    expect(cached?.state.turns.map((turn) => turn.text)).toEqual(["上次的"]);
    // 接口先到了：后来的缓存不再盖
    expect(applyHistory(talk({ history: "omem" }), history({ source: "cache" }), false)).toBeNull();
    const live = applyHistory(cached!.state, history({ messages: [{ role: "user", text: "上次的", at: at(1) }, { role: "assistant", text: "接口里的回答", at: at(2) }] }), false);
    expect(live?.state.history).toBe("omem");
    expect(live?.state.turns.map((turn) => turn.text)).toEqual(["上次的", "接口里的回答"]);
  });

  it("离线：还没读到过 omem 时显示缓存并标离线；读到过的留着，只标离线", () => {
    const first = applyHistory(talk(), history({ source: "offline", messages: [{ role: "user", text: "缓存", at: at(1) }] }), false);
    expect(first?.state).toMatchObject({ history: "offline", conversationId: "c-1" });
    expect(first?.state.turns).toHaveLength(1);
    const kept = talk({ history: "omem", turns: [{ role: "assistant", text: "最新的", at: ms(3), fromOmem: true }] });
    const later = applyHistory(kept, history({ source: "offline", messages: [] }), false);
    expect(later?.state.history).toBe("offline");
    expect(later?.state.turns.map((turn) => turn.text)).toEqual(["最新的"]);
  });

  it("点了「新对话」还没发：读回的旧对话不显示；别处另起了新对话：记录换掉", () => {
    expect(applyHistory(talk({ fresh: true }), history({ messages: [{ role: "user", text: "旧的", at: at(1) }] }), false)).toBeNull();
    const before = talk({ conversationId: "c-old", conversationIds: ["c-old"], history: "omem", turns: [{ role: "me", text: "旧的那段", at: ms(1), fromOmem: true }, { role: "note", text: "说明", at: ms(2) }] });
    const result = applyHistory(before, history({ conversationId: "c-new", conversationIds: ["c-new"], messages: [{ role: "user", text: "新的", at: at(5) }] }), false);
    expect(result?.switched).toBe(true);
    expect(result?.state.turns.map((turn) => turn.text)).toEqual(["新的"]);
    expect(result?.state.conversationIds).toEqual(["c-new"]);
    // omem 上的当前对话没了（被归档）：读回的记录清空
    const gone = applyHistory(before, history({ conversationId: null, conversationIds: [], messages: [] }), false);
    expect(gone?.state.turns.map((turn) => turn.text)).toEqual(["说明"]);
  });

  it("没有集（站点那一段）：几段对话 id 并起来，不算换了一段", () => {
    const result = applyHistory(talk({ conversationId: "c-1", conversationIds: ["c-1"] }), history({ conversationId: "c-2", conversationIds: ["c-1", "c-2"] }), true);
    expect(result?.switched).toBe(false);
    expect(result?.state.conversationIds).toEqual(["c-1", "c-2"]);
  });

  it("读回的提议只认这段对话的待处理项；同一个提议只留一张卡", () => {
    const result = applyHistory(talk(), history({ proposals: [proposal("p-1", "c-1"), proposal("p-2", null), proposal("p-3", "c-other"), proposal("p-4", "c-1", "accepted")] }), false);
    expect(result?.show.map((item) => item.id)).toEqual(["p-1"]);
    expect(applyHistory(talk(), history({ source: "offline", proposals: [proposal("p-1", "c-1")] }), false)?.show).toEqual([]);
    const cards = upsertById(upsertById([], { id: "p-1", n: 1 }), { id: "p-1", n: 2 });
    expect(cards).toEqual([{ id: "p-1", n: 2 }]);
    expect(upsertById(cards, { id: "p-2", n: 3 })).toHaveLength(2);
  });
});
